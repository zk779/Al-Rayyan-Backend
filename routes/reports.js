import express from "express";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { localDayRangeToUtc } from "../utils/dateRange.js";

const router = express.Router();
const prisma = new PrismaClient();

/* --------------------------- 🔐 AUTH MIDDLEWARE --------------------------- */
async function authenticate(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader)
        return res.status(401).json({ error: "Missing Authorization header" });

    const token = authHeader.split(" ")[1];
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await prisma.user.findUnique({ where: { id: decoded.id } });
        if (!user || !user.isActive)
            return res.status(401).json({ error: "User inactive or removed" });

        req.user = decoded;
        next();
    } catch (err) {
        return res.status(401).json({ error: "Invalid or expired token" });
    }
}

// ─────────────────────────────────────────────────────────────
// Resolve a { gte, lte } date filter from optional dateFrom/dateTo
// query params, using the caller's local timezone.
//
//  - Both given  -> full inclusive range across local calendar days
//  - Only "from" -> open-ended upward (from that local day's start onward)
//  - Only "to"   -> open-ended downward (up to that local day's end)
//  - Neither     -> null (no filter at all -> "complete" / all-time report)
// ─────────────────────────────────────────────────────────────
function resolveDateFilter(dateFrom, dateTo, timeZone) {
    if (!dateFrom && !dateTo) return null;

    const filter = {};

    if (dateFrom) {
        const range = localDayRangeToUtc(dateFrom, timeZone);
        if (range) filter.gte = range.start;
    }

    if (dateTo) {
        const range = localDayRangeToUtc(dateTo, timeZone);
        if (range) filter.lte = range.end;
    }

    return Object.keys(filter).length ? filter : null;
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// POS sales are stored net of the machine's commission (the "deducted real
// amount"), so the customer's original order amount is reconstructed from the
// net amount + commission rate: order = net / (1 - rate/100). Linear, so a
// refund's negative mirror sale comes out as the exact negative.
function posOrderFromNet(net, rate) {
  const n = Number(net) || 0;
  const r = Number(rate) || 0;
  if (r <= 0 || r >= 100) return round2(n);
  return round2(n / (1 - r / 100));
}

// `stored` = { posOrderAmount, posFee, posFeeVat } saved with the payment. Payments saved before the VAT on the
// commission was deducted have none of them: their order amount is rebuilt from net + rate and only the commission
// was taken off (no VAT).
function posLegDetail(net, rate, cardType, pos, stored = {}) {
  // stored payment amounts are exact (e.g. VAT 0.4095), so they are only cleaned of floating-point noise here
  const exact = (n) => Math.round(Number(n) * 1e8) / 1e8;
  const hasStored = stored.posFee != null && stored.posOrderAmount != null;
  const orderAmount = hasStored ? exact(stored.posOrderAmount) : posOrderFromNet(net, rate);
  const netAmount = exact(net);
  const fee = hasStored ? exact(stored.posFee) : round2(orderAmount - netAmount);
  const feeVat = hasStored ? exact(stored.posFeeVat || 0) : 0;
  return {
    cardType: cardType || null,
    commissionRate: rate ?? null,
    orderAmount,
    netAmount,
    commission: fee,
    feeVat,
    feeVatSynced: hasStored,
    terminalId: pos?.terminalId ?? null,
    providerName: pos?.providerName ?? null,
    bankName: pos?.bank?.bankName ?? null,
  };
}

// Every POS portion of a sale: the whole sale for a single POS payment, or the
// POS leg(s) of a split payment.
function buildPosLegs(s) {
  if (s.paymentType === "POS") {
    const net = s.paidAmount ?? s.sellPrice;
    return [posLegDetail(net, s.posCommissionRate, s.posCardType, s.pos, s)];
  }
  if (s.paymentType === "PARTIAL") {
    return (s.payments || [])
      .filter((p) => p.method === "POS")
      .map((p) => posLegDetail(p.amount, p.posCommissionRate, p.posCardType, p.pos, p));
  }
  return [];
}

// A sale belongs to the branch of its INVOICE (an admin can move it), not to the branch of whoever
// created it. Invoices that never got a branch fall back to their creator's.
const invoiceInBranch = (branchId) => ({
  OR: [
    { branchId },
    { branchId: { isSet: false }, user: { branchId } },
    { branchId: null, user: { branchId } },
  ],
});

router.get("/", authenticate, async (req, res) => {
  try {
    const {
      dateFrom,
      dateTo,
      timeZone,
      branchId,
      vendorId,
      customerId,
      airlineCode,
      agentId,
      paymentStatus,
      saleStatus,
      paymentMethod,
      saleType,
      order,
    } = req.query;

    // ── Resolve local-timezone-aware date filter (null = complete/all-time) ──
    const dateFilter = resolveDateFilter(dateFrom, dateTo, timeZone);

    // Sort direction for the sales rows below — defaults to newest first.
    const sortDirection = String(order || "").toLowerCase() === "asc" ? "asc" : "desc";

    // ── Resolve airlineCode -> airlineId (Sale stores airlineId, not code) ──
    let airlineId;
    if (airlineCode) {
      const airline = await prisma.airlineCode.findFirst({
        where: {
          OR: [{ airlineCode }, { iataName: airlineCode }],
        },
        select: { id: true },
      });
      airlineId = airline?.id;
      // If a code was given but nothing matched, force an empty result
      // rather than silently ignoring the filter.
      if (!airlineId) {
        return res.json({
          success: true,
          data: { sales: [], refunds: [], expenses: [] },
          totals: emptyTotals(),
          meta: buildMeta(dateFilter, { sales: 0, refunds: 0, expenses: 0 }),
        });
      }
    }

    // Sale-type filter, shared by the sales rows and the refunds below.
    // Legacy sales have no saleType stored, so AIRLINE also matches "not set".
    const saleTypeWhere =
      ["HOTEL", "INSURANCE"].includes(String(saleType || "").toUpperCase())
        ? { saleType: String(saleType).toUpperCase() }
        : String(saleType || "").toUpperCase() === "AIRLINE"
          ? { OR: [{ saleType: "AIRLINE" }, { saleType: null }, { saleType: { isSet: false } }] }
          : {};

    // ── Build Sale where clause ────────────────────────────────────────
    const saleWhere = {
      invoice: {
        ...(dateFilter ? { saleDate: dateFilter } : {}),
        ...(agentId ? { userId: agentId } : {}),
        ...(branchId ? invoiceInBranch(branchId) : {}),
      },
      ...(vendorId ? { vendorId } : {}),
      ...(customerId ? { customerId } : {}),
      ...(airlineId ? { airlineId } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
      // VOID sales (tickets cancelled with the vendor) are not sales — they only show up when
      // asked for; their profit (our own service charge) is added to the totals separately.
      ...(saleStatus ? { status: saleStatus } : { status: { not: "VOID" } }),
      ...saleTypeWhere,
      ...(paymentMethod === "POS"
        ? { OR: [{ paymentType: "POS" }, { payments: { some: { method: "POS" } } }] }
        : paymentMethod
          ? { paymentType: paymentMethod }
          : {}),
    };

    const sales = await prisma.sale.findMany({
      where: saleWhere,
      include: {
        invoice: {
          include: {
            user: {
              select: { id: true, fullName: true, branchId: true },
            },
          },
        },
        airline: { select: { airlineName: true, airlineCode: true, iataName: true } },
        vendor: { select: { id: true, vendorName: true } },
        customer: { select: { id: true, customerName: true } },
        pos: { select: { terminalId: true, providerName: true, bank: { select: { bankName: true } } } },
        payments: {
          where: { method: "POS" },
          select: {
            method: true,
            amount: true,
            posCardType: true,
            posCommissionRate: true, posOrderAmount: true, posFee: true, posFeeVat: true,
            pos: { select: { terminalId: true, providerName: true, bank: { select: { bankName: true } } } },
          },
        },
      },
      // Sort by the invoice's saleDate (the date the report is filtered/
      // grouped by), not createdAt — a backdated sale should sort by the
      // date it's dated for, not when the row happened to be inserted.
      orderBy: { invoice: { saleDate: sortDirection } },
    });
    
    const flatSales = sales.map((s) => {
      const paxVat = s.paxVat || 0;
      const vatAmount = s.vatAmount || 0;
      const vatTotal = paxVat + vatAmount;
      const posLegs = buildPosLegs(s);

      return {
        id: s.id,
        date: s.invoice?.saleDate ?? s.createdAt,
        invoiceNumber: s.invoice?.invoiceNo ?? null,
        airline: s.airline?.airlineCode ?? s.airline?.iataName ?? "-",
        airlineName: s.airline?.airlineName ?? "-",
        documentNo: s.documentNo,
        vendor: s.vendor?.vendorName ?? "-",
        vendorId: s.vendorId,
        customer: s.customer?.customerName ?? "",
        customerId: s.customerId,
        branchId: s.invoice?.branchId ?? s.invoice?.user?.branchId ?? null,
        agent: s.invoice?.user?.fullName ?? "-",
        agentId: s.invoice?.userId ?? null,
        paymentMethod: s.paymentType,
        saleType: s.saleType || "AIRLINE",
        routeType: s.routeType || null,
        paymentStatus: s.paymentStatus,
        status: s.status,
        netPrice: s.netPrice,
        sellPrice: s.sellPrice,
        // Profit as stored — no VAT subtraction.
        profit: s.profit,
        // VAT — informational only, not deducted from profit.
        paxVat,
        vatAmount,
        vatTotal,
        paidAmount: s.paidAmount,
        // POS details — one entry per POS portion (single POS, or the POS leg of a split)
        posLegs,
        hasPos: posLegs.length > 0,
        posOrderAmount: round2(posLegs.reduce((a, l) => a + l.orderAmount, 0)),
        posNetAmount: round2(posLegs.reduce((a, l) => a + l.netAmount, 0)),
        posCommission: round2(posLegs.reduce((a, l) => a + l.commission, 0)),
        posFeeVat: round2(posLegs.reduce((a, l) => a + l.feeVat, 0)),
        isNegativeSaleEntry: s.profit < 0, // flag so the UI can badge refund-reversal rows if desired
      };
    });

    // ── Build Refund where clause ──────────────────────────────────────
    // Refunds don't carry vendor/customer/branch directly — filter via
    // their related sale, and via processedById for the agent filter.
    // Profit + VAT of the VOID sales in the same period: our own service charge is profit
    // and its 15% is VAT. Skipped under customer / payment filters (a void has neither).
    const voidRows =
      saleStatus === "VOID"
        ? flatSales.filter((r) => r.status === "VOID")
        : !customerId && !paymentStatus && !paymentMethod && !saleStatus
          ? await prisma.sale.findMany({
              where: {
                status: "VOID",
                invoice: saleWhere.invoice,
                ...(vendorId ? { vendorId } : {}),
                ...(airlineId ? { airlineId } : {}),
                ...saleTypeWhere,
              },
              select: { profit: true, vatAmount: true },
            })
          : [];

    const refundWhere = {
      ...(dateFilter ? { refundDate: dateFilter } : {}),
      ...(agentId ? { processedById: agentId } : {}),
      ...(vendorId || customerId || branchId || airlineId || Object.keys(saleTypeWhere).length
        ? {
            sale: {
              ...(vendorId ? { vendorId } : {}),
              ...(customerId ? { customerId } : {}),
              ...(airlineId ? { airlineId } : {}),
              ...(branchId ? { invoice: invoiceInBranch(branchId) } : {}),
              ...saleTypeWhere,
            },
          }
        : {}),
    };

    const refunds = await prisma.refund.findMany({
      where: refundWhere,
      include: {
        sale: {
          include: {
            vendor: { select: { vendorName: true } },
            customer: { select: { customerName: true } },
            invoice: { select: { invoiceNo: true } },
          },
        },
        processedBy: { select: { fullName: true } },
      },
      orderBy: { refundDate: "desc" },
    });

    const flatRefunds = refunds.map((r) => ({
      id: r.id,
      saleId: r.saleId,
      date: r.refundDate,
      status: r.status,
      originalAmount: r.originalSaleAmount,
      // Profit of the ORIGINAL ticket that was refunded — the base the refund VAT is taken on
      originalProfit: Number(r.sale?.profit || 0),
      customerRefundAmount: r.customerRefundAmount,
      vendorRefundAmount: r.vendorRefundAmount,
      refundFee: r.refundFee,
      cancellationCharges: r.cancellationCharges || 0, // treated as profit — see rule #3
      netRefundToCustomer: r.netRefundToCustomer,
      netCostToUs: r.netCostToUs,
      refundReason: r.refundReason,
      remarks: r.remarks,
      vendor: r.sale?.vendor?.vendorName ?? "-",
      customer: r.sale?.customer?.customerName ?? "-",
      invoiceNumber: r.sale?.invoice?.invoiceNo ?? "-",
      agent: r.processedBy?.fullName ?? "-",
    }));

    // ── Build Expense where clause ──────────────────────────────────────
    // Only APPROVED expenses post to the ledger and count toward reports.
    const expenseWhere = {
      ...(dateFilter ? { expenseDate: dateFilter } : {}),
      status: "APPROVED",
      ...(branchId ? { branchId } : {}),
      ...(agentId ? { userId: agentId } : {}),
    };

    const expenses = await prisma.expense.findMany({
      where: expenseWhere,
      include: {
        branch: { select: { name: true } },
        user: { select: { fullName: true } },
      },
      orderBy: { expenseDate: "desc" },
    });

    const flatExpenses = expenses.map((e) => ({
      id: e.id,
      expenseDate: e.expenseDate,
      category: e.category,
      amount: e.amount,
      branchId: e.branchId,
      branchName: e.branch?.name ?? "-",
      paymentMode: e.paymentMode,
      description: e.description,
      agent: e.user?.fullName ?? "-",
    }));

    // ── Compute report-wide totals using the corrected business rules ───
    const totals = computeTotals(flatSales, flatRefunds, flatExpenses, voidRows);

    return res.json({
      success: true,
      data: {
        sales: flatSales,
        refunds: flatRefunds,
        expenses: flatExpenses,
      },
      totals,
      meta: buildMeta(dateFilter, {
        sales: flatSales.length,
        refunds: flatRefunds.length,
        expenses: flatExpenses.length,
      }),
    });
  } catch (err) {
    console.error("GET /api/reports error:", err);
    return res.status(500).json({
      success: false,
      error: "Internal server error while generating report",
    });
  }
});

// ─────────────────────────────────────────────────────────────
// Shared totals calculator — used by both the row-level "/" endpoint
// and can be reused anywhere else totals need to be derived consistently.
// ─────────────────────────────────────────────────────────────
function computeTotals(flatSales, flatRefunds, flatExpenses, voidRows = []) {
  const statsSales = flatSales.filter((r) => r.status !== "REFUNDED" && r.status !== "VOID");
  // Our own service charge on voided tickets: profit, with its 15% as VAT
  const voidProfit = voidRows.reduce((s, r) => s + Number(r.profit || 0), 0);
  const voidVat = voidRows.reduce((s, r) => s + Number(r.vatAmount || 0), 0);

  const totalSellPrice = statsSales.reduce((s, r) => s + (r.sellPrice || 0), 0);
  const totalPaid = statsSales.reduce((s, r) => s + (r.paidAmount || 0), 0);

  // VAT — displayed as its own figure. Informational only; NOT deducted
  // from profit anywhere below.
  const totalPaxVat = statsSales.reduce((s, r) => s + (r.paxVat || 0), 0);
  const totalVatAmount = statsSales.reduce((s, r) => s + (r.vatAmount || 0), 0) + voidVat;
  const totalVat = totalPaxVat + totalVatAmount;
  const totalNetPrice = flatSales
    .filter((r) => r.status === "COMPLETED")
    .reduce((s, r) => s + (r.netPrice || 0), 0);
  const totalProfit = statsSales.reduce((s, r) => s + (r.profit || 0), 0) + voidProfit;

  // Cancellation charges are profit kept by the business — add on top.
  const totalCancellationCharges = flatRefunds.reduce(
    (s, r) => s + (r.cancellationCharges || 0),
    0,
  );
  const totalRefundedToCustomers = flatRefunds.reduce(
    (s, r) => s + (r.netRefundToCustomer || 0),
    0,
  );
  const totalRefundCostToUs = flatRefunds.reduce(
    (s, r) => s + (r.netCostToUs || 0),
    0,
  );

  // VAT on profit, same margin-scheme maths as the VAT report (exclusive 15%).
  const totalProfitVat = round2(totalProfit * 0.15);
  // Refunded VAT: 15% of the profit of the refunded tickets. Each refund is one
  // row in the refunds table, so a ticket's profit is counted exactly once —
  // never via the negative mirror sale a refund creates (those carry their own
  // negative profit inside totalProfit and are not read here).
  const totalRefundedProfit = round2(flatRefunds.reduce((s, r) => s + (r.originalProfit || 0), 0));
  const totalRefundVat = round2(totalRefundedProfit * 0.15);

  const totalExpenses = flatExpenses.reduce((s, e) => s + (e.amount || 0), 0);
  const netRevenue = totalProfit + totalCancellationCharges - totalExpenses;

  const outstandingDue = totalSellPrice - totalPaid;

  // POS stats — same REFUNDED exclusion as the other sale figures, so a
  // refund's negative mirror row nets out against the original.
  const posSales = statsSales.filter((r) => r.hasPos);
  const posByCard = new Map();
  posSales.forEach((r) =>
    r.posLegs.forEach((l) => {
      const key = l.cardType || "Unknown";
      const row = posByCard.get(key) || { cardType: key, commissionRate: l.commissionRate, count: 0, orderAmount: 0, netAmount: 0, commission: 0, feeVat: 0 };
      row.count += 1;
      row.orderAmount += l.orderAmount;
      row.netAmount += l.netAmount;
      row.commission += l.commission;
      row.feeVat += l.feeVat;
      posByCard.set(key, row);
    }),
  );
  const totalPosOrderAmount = round2(posSales.reduce((s, r) => s + r.posOrderAmount, 0));
  const totalPosNetAmount = round2(posSales.reduce((s, r) => s + r.posNetAmount, 0));
  const totalPosCommission = round2(posSales.reduce((s, r) => s + r.posCommission, 0));
  const totalPosFeeVat = round2(posSales.reduce((s, r) => s + (r.posFeeVat || 0), 0));

  // Per-route-type stats (ZERO_VAT / DOMESTIC). Same rows as Total Sales — i.e.
  // after every report filter, REFUNDED-status rows excluded and the negative
  // refund-reversal rows kept so refunds net out — so the cards always add up to
  // (a part of) the headline figures.
  const routeStats = (routeType) => {
    const KNOWN = ["ZERO_VAT", "DOMESTIC", "MIXED"];
    // routeType === null -> sales with no (or an unrecognised) route type, e.g. older sales
    const rows = statsSales.filter((r) =>
      routeType === null ? !KNOWN.includes(r.routeType) : r.routeType === routeType,
    );
    const sum = (key) => round2(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0));
    return {
      count: rows.length,
      totalSell: sum("sellPrice"),
      totalNet: sum("netPrice"),
      totalProfit: sum("profit"),
      totalPaxVat: sum("paxVat"),
      totalVatAmount: sum("vatAmount"),
    };
  };
  const zeroVat = routeStats("ZERO_VAT");
  const domestic = routeStats("DOMESTIC");
  const mixed = routeStats("MIXED");
  const unclassified = routeStats(null);

  return {
    totalSellPrice,
    totalNetPrice,     // ✅ now COMPLETED-only, computed separately above
    totalPaid,
    outstandingDue,

    totalProfitVat,       // 15% of totalProfit
    totalRefundedProfit, // profit of the refunded tickets (once each)
    totalRefundVat,      // 15% of totalRefundedProfit

    totalPaxVat,      // informational only
    totalVatAmount,   // informational only
    totalVat,         // informational only

    totalProfit,                // sum of raw sale profit, REFUNDED rows excluded, incl. negative reversal rows
    totalCancellationCharges,   // added to profit
    totalRefundedToCustomers,   // informational only
    totalRefundCostToUs,        // informational only

    totalExpenses,

    netRevenue,                 // = totalProfit + totalCancellationCharges - totalExpenses

    zeroVat,    // ZERO_VAT-route sales: { count, totalSell, totalNet, totalProfit, ... }
    domestic,  // DOMESTIC-route sales (domestic flights + domestic hotels)
    mixed,     // MIXED-route sales (KSA <-> international)
    unclassified, // sales with no route type saved (zeroVat + domestic + mixed + this = all sales)

    posSalesCount: posSales.length,
    totalPosOrderAmount,    // what customers actually swiped on the machine
    totalPosNetAmount,      // what reached the bank after commission
    totalPosCommission,     // the machines' commission
    totalPosFeeVat,         // 15% VAT charged on that commission (payments saved before it was deducted have none)
    // order - commission - VAT = net received
    posByCardType: [...posByCard.values()].map((r) => ({
      ...r,
      orderAmount: round2(r.orderAmount),
      netAmount: round2(r.netAmount),
      commission: round2(r.commission),
      feeVat: round2(r.feeVat),
    })),

    salesCount: statsSales.length,
    refundsCount: flatRefunds.length,
    expensesCount: flatExpenses.length,
    avgSaleValue: statsSales.length ? totalSellPrice / statsSales.length : 0,
  };
}

function emptyTotals() {
  return computeTotals([], [], []);
}

function buildMeta(dateFilter, counts) {
  return {
    dateFrom: dateFilter?.gte ?? null,
    dateTo: dateFilter?.lte ?? null,
    isCompleteRange: !dateFilter, // true when no dateFrom/dateTo was given (all-time report)
    salesCount: counts.sales,
    refundsCount: counts.refunds,
    expensesCount: counts.expenses,
  };
}

// ─────────────────────────────────────────────────────────────
// GET /api/reports/summary
// Lightweight KPI-only endpoint using the same corrected business rules,
// computed via DB aggregates instead of pulling full row-level data.
// ─────────────────────────────────────────────────────────────
router.get("/summary", authenticate, async (req, res) => {
  try {
    const { dateFrom, dateTo, timeZone, branchId, vendorId, customerId, agentId } = req.query;

    const dateFilter = resolveDateFilter(dateFrom, dateTo, timeZone);

    const saleWhere = {
      invoice: {
        ...(dateFilter ? { saleDate: dateFilter } : {}),
        ...(agentId ? { userId: agentId } : {}),
        ...(branchId ? invoiceInBranch(branchId) : {}),
      },
      ...(vendorId ? { vendorId } : {}),
      ...(customerId ? { customerId } : {}),
    };

    const [statsAgg, netPriceAgg, refundsAgg, expensesAgg, voidAgg] = await Promise.all([
      // ✅ One aggregate for everything that should exclude REFUNDED-status
      // sales (sellPrice, paidAmount, VAT, profit, count). The reversal
      // (negative) Sale row created by a refund is NOT REFUNDED-status, so
      // it stays in and correctly pulls these sums down.
      prisma.sale.aggregate({
        where: { ...saleWhere, status: { notIn: ["REFUNDED", "VOID"] } },
        _sum: {
          sellPrice: true,
          paidAmount: true,
          paxVat: true,
          vatAmount: true,
          profit: true,
        },
        _count: true,
      }),
      // ✅ Total Net Price — COMPLETED ("confirmed") sales only.
      prisma.sale.aggregate({
        where: { ...saleWhere, status: "COMPLETED" },
        _sum: { netPrice: true },
      }),
      prisma.refund.aggregate({
        where: {
          ...(dateFilter ? { refundDate: dateFilter } : {}),
          ...(agentId ? { processedById: agentId } : {}),
        },
        _sum: { netRefundToCustomer: true, cancellationCharges: true, netCostToUs: true },
        _count: true,
      }),
      prisma.expense.aggregate({
        where: {
          ...(dateFilter ? { expenseDate: dateFilter } : {}),
          status: "APPROVED",
          ...(branchId ? { branchId } : {}),
        },
        _sum: { amount: true },
        _count: true,
      }),
      // our own service charge on voided tickets: profit + its VAT
      prisma.sale.aggregate({
        where: { ...saleWhere, status: "VOID" },
        _sum: { profit: true, vatAmount: true },
      }),
    ]);

    const totalSellPrice = statsAgg._sum.sellPrice || 0;
    const totalNetPrice = netPriceAgg._sum.netPrice || 0; // ✅ COMPLETED-only
    // ✅ Profit as stored, REFUNDED sales excluded — no VAT subtraction.
    const totalProfit = (statsAgg._sum.profit || 0) + (voidAgg._sum.profit || 0);
    const totalPaxVat = statsAgg._sum.paxVat || 0;
    const totalVatAmount = (statsAgg._sum.vatAmount || 0) + (voidAgg._sum.vatAmount || 0);
    const totalVat = totalPaxVat + totalVatAmount; // informational only

    const totalPaid = statsAgg._sum.paidAmount || 0;
    const totalCancellationCharges = refundsAgg._sum.cancellationCharges || 0; // ✅ business rule #3
    const totalRefundedToCustomers = refundsAgg._sum.netRefundToCustomer || 0; // informational only
    const totalRefundCostToUs = refundsAgg._sum.netCostToUs || 0; // informational only
    const totalExpenses = expensesAgg._sum.amount || 0;

    // ✅ business rule #2 — refunds NOT subtracted again here, since the
    // negative sale rows already pulled totalProfit down.
    const netRevenue = totalProfit + totalCancellationCharges - totalExpenses;

    return res.json({
      success: true,
      data: {
        totalSellPrice,
        totalNetPrice,
        totalPaxVat,
        totalVatAmount,
        totalVat,
        totalProfit,
        totalCancellationCharges,
        totalRefundedToCustomers,
        totalRefundCostToUs,
        totalExpenses,
        outstandingDue: totalSellPrice - totalPaid,
        netRevenue,
        salesCount: statsAgg._count,
        refundsCount: refundsAgg._count,
        expensesCount: expensesAgg._count,
        avgSaleValue: statsAgg._count ? totalSellPrice / statsAgg._count : 0,
      },
      meta: {
        dateFrom: dateFilter?.gte ?? null,
        dateTo: dateFilter?.lte ?? null,
        isCompleteRange: !dateFilter,
      },
    });
  } catch (err) {
    console.error("GET /api/reports/summary error:", err);
    return res.status(500).json({
      success: false,
      error: "Internal server error while generating summary",
    });
  }
});


// ─────────────────────────────────────────────────────────────
// Balance due of each branch: what customers still owe on the sales of that branch (sell price - paid, over
// every sale that is not void / refunded-status — the same rule as the "Outstanding Due" figure above).
// A sale belongs to the branch of its invoice (falling back to the invoice creator's branch).
// ─────────────────────────────────────────────────────────────
router.get("/branch-dues", authenticate, async (req, res) => {
  try {
    const [branches, sales] = await Promise.all([
      prisma.branch.findMany({ select: { id: true, name: true, code: true, isActive: true }, orderBy: { name: "asc" } }),
      prisma.sale.findMany({
        where: { status: { notIn: ["REFUNDED", "VOID"] }, paymentStatus: { in: ["DUE", "PARTIAL"] } },
        select: {
          sellPrice: true,
          paidAmount: true,
          invoice: { select: { branchId: true, user: { select: { branchId: true } } } },
        },
      }),
    ]);

    const byBranch = new Map(branches.map((b) => [b.id, { branchId: b.id, name: b.name, code: b.code, isActive: b.isActive, totalDue: 0, dueCount: 0 }]));
    const none = { branchId: null, name: "No branch", code: null, isActive: true, totalDue: 0, dueCount: 0 };
    for (const s of sales) {
      const due = (Number(s.sellPrice) || 0) - (Number(s.paidAmount) || 0);
      if (due <= 0) continue;
      const id = s.invoice?.branchId || s.invoice?.user?.branchId || null;
      const row = (id && byBranch.get(id)) || none;
      row.totalDue += due;
      row.dueCount += 1;
    }
    const rows = [...byBranch.values(), ...(none.dueCount ? [none] : [])]
      .filter((r) => r.isActive || r.dueCount > 0)
      .map((r) => ({ ...r, totalDue: round2(r.totalDue) }));
    const total = round2(rows.reduce((a, r) => a + r.totalDue, 0));

    return res.json({ success: true, data: rows, meta: { total, totalCount: rows.reduce((a, r) => a + r.dueCount, 0) } });
  } catch (err) {
    console.error("GET /api/reports/branch-dues error:", err);
    return res.status(500).json({ success: false, error: "Failed to calculate the balance due of each branch" });
  }
});

export default router;