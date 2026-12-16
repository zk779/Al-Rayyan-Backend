import express from "express";
import { loadRefundSyncState } from "../utils/refundSync.js";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { generateNextSalesInvoiceNo } from "../utils/invoiceNo.js";
import { localDayRangeToUtc } from "../utils/dateRange.js";
import { isVoidLine, makeVoidHandlers } from "../utils/voidSale.js";

const router = express.Router();
const prisma = new PrismaClient();
const voidSales = makeVoidHandlers({ prisma, generateNextSalesInvoiceNo });

/* --------------------------- 🔐 AUTH MIDDLEWARE --------------------------- */
async function authenticate(req, res, next) {
	const authHeader = req.headers.authorization;
	if (!authHeader)
		return res.status(401).json({ error: "Missing Authorization header" });

	const token = authHeader.split(" ")[1];
	try {
		const decoded = jwt.verify(token, process.env.JWT_SECRET);
		const user = await prisma.user.findUnique({
			where: { id: decoded.id },
			include: {
				role: {
					include: { permissionLinks: { include: { permission: true } } },
				},
			},
		});
		if (!user || !user.isActive)
			return res.status(401).json({ error: "User inactive or removed" });

		req.user = {
			...decoded,
			permissions: user.role?.permissionLinks.map((link) => link.permission.name) || [],
				roleName: user.role?.name || null,
		};
		next();
	} catch (err) {
		return res.status(401).json({ error: "Invalid or expired token" });
	}
}
// Resolves the sale-type specific "stay" fields for one sale payload.
// AIRLINE (the default) carries none of them; HOTEL and INSURANCE require valid check-in and
// check-out dates (INSURANCE: the policy's start and end; the end may not be before the start) and take an optional
// hotel name / insurance company. `current` is the existing DB row when editing, so fields that
// aren't resent keep their stored value.
function resolveStay(src, current = {}) {
	const saleType = String(src.saleType ?? current.saleType ?? "AIRLINE").toUpperCase();
	if (!["AIRLINE", "HOTEL", "INSURANCE"].includes(saleType))
		throw new Error("saleType must be AIRLINE, HOTEL or INSURANCE");

	if (saleType !== "HOTEL" && saleType !== "INSURANCE")
		return { saleType, checkInDate: null, checkOutDate: null, hotelName: null };

	const pick = (key) => (src[key] !== undefined ? src[key] : current[key]);
	const checkInDate = pick("checkInDate") ? new Date(pick("checkInDate")) : null;
	const checkOutDate = pick("checkOutDate") ? new Date(pick("checkOutDate")) : null;

	if (!checkInDate || isNaN(checkInDate.getTime()))
		throw new Error(`checkInDate is required for ${saleType} sales`);
	if (!checkOutDate || isNaN(checkOutDate.getTime()))
		throw new Error(`checkOutDate is required for ${saleType} sales`);
	if (checkOutDate < checkInDate)
		throw new Error("checkOutDate cannot be before checkInDate");

	const hotelName = String(pick("hotelName") ?? "").trim() || null;
	return { saleType, checkInDate, checkOutDate, hotelName };
}

// The vendor's own service charges (and the 15% VAT on them). They are already INSIDE netPrice —
// the forms send netPrice as net amount + charges + VAT — so the ledger, profit and every report
// work unchanged; they are only stored so the breakdown can be shown again when the sale is
// edited. Nothing is read from `current` unless the payload doesn't mention them at all.
function resolveVendorCharges(src, netPrice, current = null) {
	// (Hotel and insurance sales are priced exactly like a flight sale: basic fare, vendor charges
	// and the 15% VAT on them, so they go through the same check.)
	if (src.vendorServiceCharge === undefined && current) {
		return {
			vendorServiceCharge: Number(current.vendorServiceCharge || 0),
			vendorVat: Number(current.vendorVat || 0),
		};
	}
	const vendorServiceCharge = Number(src.vendorServiceCharge || 0);
	if (isNaN(vendorServiceCharge) || vendorServiceCharge < 0)
		throw new Error("Vendor service charges cannot be negative");
	const vendorVat = Math.round((vendorServiceCharge * 0.15 + Number.EPSILON) * 100) / 100;
	if (src.vendorVat != null && src.vendorVat !== "" && Math.abs(Number(src.vendorVat) - vendorVat) > 0.011)
		throw new Error(`Vendor VAT must be 15% of the vendor service charges (${vendorVat.toFixed(2)})`);
	if (vendorServiceCharge + vendorVat > Number(netPrice) + 0.005)
		throw new Error("Net price cannot be less than the vendor service charges plus their VAT");
	return { vendorServiceCharge, vendorVat };
}

// Which branch an invoice (and so its sales) belongs to. Normally the creator's own; only an admin
// can put one in another branch — when creating, editing, or moving it from the Sales Report.
const isAdminUser = (req) => String(req.user?.roleName || req.user?.role || "").toUpperCase() === "ADMIN";
async function resolveInvoiceBranch(req, requested, fallback = null) {
	const wanted = requested ? String(requested) : null;
	if (!wanted) return fallback;
	if (!isAdminUser(req)) {
		if (wanted === (req.user.branchId || null)) return fallback;
		throw new Error("Only an admin can assign a sale to another branch");
	}
	const branch = await prisma.branch.findUnique({ where: { id: wanted }, select: { id: true } });
	if (!branch) throw new Error("Branch not found");
	return branch.id;
}

// The card fee fields of a POS payment (order amount, commission, 15% VAT on it): a non-negative number, or null.
// Payment amounts are kept exactly (0.4095 stays 0.4095); only binary floating-point noise is cleaned off.
const posAmt = (v) => {
	if (v === undefined || v === null || v === "") return null;
	const n = Number(v);
	return isNaN(n) || n < 0 ? null : Math.round(n * 1e8) / 1e8;
};

// The agent of an invoice is the user who created it (SalesInvoice.userId). Normally that is the signed-in user;
// only an admin can put another (active) user on it — when creating, editing, or from the Sales Report.
async function resolveInvoiceAgent(req, requested, fallback = null) {
	const wanted = requested ? String(requested) : null;
	if (!wanted) return fallback;
	if (!isAdminUser(req)) {
		if (wanted === req.user.id) return fallback;
		throw new Error("Only an admin can assign a sale to another agent");
	}
	const agent = await prisma.user.findUnique({ where: { id: wanted }, select: { id: true, isActive: true } });
	if (!agent) throw new Error("Agent not found");
	if (!agent.isActive) throw new Error("This agent is not active");
	return agent.id;
}

// A ticket (document number) that has a VOID is finished: it can't be sold again, refunded or voided
// twice. Returns [{ documentNo, invoiceNo }] for every one of `documentNos` that has a void.
async function findVoidedDocuments(documentNos, excludeSaleId = null) {
	const docs = [...new Set((documentNos || []).map((d) => String(d ?? "").trim()).filter(Boolean))];
	if (!docs.length) return [];
	const voids = await prisma.sale.findMany({
		where: {
			status: "VOID",
			OR: docs.map((d) => ({ documentNo: { equals: d, mode: "insensitive" } })),
			...(excludeSaleId ? { id: { not: excludeSaleId } } : {}),
		},
		select: { documentNo: true, invoice: { select: { invoiceNo: true } } },
	});
	return voids.map((v) => ({ documentNo: v.documentNo, invoiceNo: v.invoice?.invoiceNo || null }));
}
const voidedMessage = (v) =>
	`Document No "${v.documentNo}" is VOID${v.invoiceNo ? ` (invoice ${v.invoiceNo})` : ""} — a new sale is not allowed for a voided ticket`;

router.get("/", authenticate, async (req, res) => {
	try {
		const { search, dateFrom, dateTo, order, sortBy, createdById, branchId, tz, saleType } = req.query;

		const filters = [];

		// Search across invoiceNo (on the parent invoice) OR documentNo/remarks
		if (search) {
			filters.push({
				OR: [
					{ invoice: { invoiceNo: { contains: search, mode: "insensitive" } } },
					{ documentNo: { contains: search, mode: "insensitive" } },
					{ remarks: { contains: search, mode: "insensitive" } },
					{ hotelName: { contains: search, mode: "insensitive" } }
				]
			});
		}
		// VOID sales (tickets cancelled with the vendor) are listed with the others.
		// ?saleType=VOID shows only those; ?saleType=AIRLINE means airline sales, not voids.
		if (String(saleType || "").toUpperCase() === "VOID") filters.push({ status: "VOID" });
		else if (String(saleType || "").toUpperCase() === "AIRLINE") filters.push({ status: { not: "VOID" } });

		// Optional ?saleType=AIRLINE|HOTEL. Legacy sales that predate the field have
		// no saleType stored at all, so AIRLINE must also match "field not set"
		// (Mongo's `not: "HOTEL"` would skip those documents entirely).
		if (["HOTEL", "INSURANCE"].includes(String(saleType || "").toUpperCase())) {
			filters.push({ saleType: String(saleType).toUpperCase() });
		} else if (String(saleType || "").toUpperCase() === "AIRLINE") {
			filters.push({ OR: [{ saleType: "AIRLINE" }, { saleType: null }, { saleType: { isSet: false } }] });
		}

		const permissions = req.user.permissions || [];

		if (permissions.includes("SALE_VIEW_ALL")) {
			if (createdById) filters.push({ invoice: { userId: createdById } });

			// Filter to a single branch when requested — otherwise no branch
			// restriction is applied and invoices from all branches are returned.
			if (branchId) filters.push({ invoice: { branchId } });
		} else if (permissions.includes("SALE_VIEW_BRANCH")) {
			filters.push({ invoice: { branchId: req.user.branchId || null } });
		} else {
			filters.push({ invoice: { userId: req.user.id } });
		}
		// Searching by invoice #/document #/remarks looks across ALL dates —
		// the whole point of a text search is finding something you can't
		// place in time, so the date range is ignored while `search` is set.
		if ((dateFrom || dateTo) && !search) {
			const saleDateFilter = {};
			const fromRange = localDayRangeToUtc(dateFrom, tz);
			if (fromRange) saleDateFilter.gte = fromRange.start;
			const toRange = localDayRangeToUtc(dateTo, tz);
			if (toRange) saleDateFilter.lte = toRange.end;
			if (Object.keys(saleDateFilter).length > 0) {
				filters.push({ invoice: { saleDate: saleDateFilter } });
			}
		}

		const where = filters.length > 0 ? { AND: filters } : {};
		const sortDirection = String(order || "").toLowerCase() === "asc" ? "asc" : "desc";

		// No skip/take — the whole filtered set is returned in one go and
		// paginated client-side (by page size only, no re-request per page).
		const [sales, summary, summarySales] = await prisma.$transaction([
			prisma.sale.findMany({
				where,
				// ?sortBy=invoiceNo lists by invoice number (the numbers are fixed-width, so text order is numeric
				// order); a sale's own order inside one invoice stays the order it was entered
				orderBy:
					String(sortBy || "") === "invoiceNo"
						? [{ invoice: { invoiceNo: sortDirection } }, { createdAt: "asc" }]
						: { invoice: { saleDate: sortDirection } },
				select: {
					id: true,
					netPrice: true,
					sellPrice: true,
					profit: true,
					status: true,
					documentNo: true,
					paymentType: true,
					paymentStatus: true,
					paidAmount: true,
					customerId: true,
					remarks: true,
					pnr: true,
					paxName: true,
					saleType: true,
					checkInDate: true,
					checkOutDate: true,
					hotelName: true,
					destinations: true,
						routeType: true,
						paxVat: true,
						discount: true,
						vatAmount: true,
						vendorId: true,
						airlineId: true,
						vendorServiceCharge: true,
						vendorVat: true,
						voidCharges: true,
						companyServiceCharge: true,
					invoice: {
						select: {
							id: true,
							invoiceNo: true,
							saleDate: true,
							createdAt: true,
							user: { select: { id: true, fullName: true, email: true } },
							branch: { select: { id: true, name: true, code: true } }
						}
					},
					vendor: {
						select: {
							vendorName: true,
							category: true,
							account: { select: { balance: true } }
						}
					},
					airline: { select: { airlineCode: true, airlineName: true } },
					customer: {
						select: {
							customerName: true,
							phone: true,
							account: { select: { balance: true } }
						}
					},
					// Cash account (populated when paymentType = CASH)
					account: { select: { balance: true } },
					// Bank account (populated when paymentType = BANK_TRANSFER)
					bank: {
						select: {
							bankName: true,
							account: { select: { balance: true } }
						}
					},
					// POS terminal (populated when paymentType = POS)
					pos: {
						select: {
							id: true,
							terminalId: true,
							providerName: true,
							bank: { select: { bankName: true, account: { select: { balance: true } } } }
						}
					},
					// Payment legs for PARTIAL sales — breakdown of how it was split
					payments: {
						select: {
							id: true,
							method: true,
							amount: true,
							remarks: true,
							paymentDate: true,
							posCardType: true,
							posCommissionRate: true, posOrderAmount: true, posFee: true, posFeeVat: true,
							bank: { select: { bankName: true } },
							pos: {
								select: {
									id: true,
									terminalId: true,
									providerName: true,
									bank: { select: { bankName: true } }
								}
							},
							customer: { select: { customerName: true } },
							account: { select: { balance: true } }
						}
					},
					// Refund created FROM this sale (original sale side)
					refunds: {
						select: {
							id: true,
							status: true,
							refundDate: true,
							netRefundToCustomer: true,
							vendorRefundAmount: true,
							refundFee: true,
							cancellationCharges: true,
							refundReason: true,
							remarks: true,
							refundType: true,
							bank: { select: { bankName: true } },
						}
					},
					// Refund that CREATED this sale (negative mirror sale side)
					refundRecord: {
						select: {
							id: true,
							status: true,
							refundDate: true,
							netRefundToCustomer: true,
							vendorRefundAmount: true,
							refundFee: true,
							cancellationCharges: true,
							refundReason: true,
							remarks: true,
							refundType: true,
							bank: { select: { bankName: true } },
						}
					}
				}
			}),
			// Grand totals across the whole filtered set.
			prisma.sale.aggregate({ where, _sum: { netPrice: true, sellPrice: true, profit: true } }),
			// Net and sell leave voids out: a void's "sell" is only the amount the vendor gives
			// back, not a sale. Its profit (our own service charge) stays in the profit total.
			prisma.sale.aggregate({
				where: { AND: [where, { status: { not: "VOID" } }] },
				_sum: { netPrice: true, sellPrice: true },
			})
		]);

		// refunds whose original sale was changed afterwards (shown as "sync needed" on both rows)
		const refundIdsOnPage = [...new Set(sales.map((s) => (s.refunds && s.refunds[0]?.id) || s.refundRecord?.id).filter(Boolean))];
		const syncState = await loadRefundSyncState(prisma, refundIdsOnPage);

		const data = sales.map(s => {
			const sellPrice = Number(s.sellPrice || 0);
			const paidAmount = Number(s.paidAmount || 0);
			const dueAmount = Math.max(sellPrice - paidAmount, 0);

			// Original sale (has its own refunds[0]) OR negative mirror
			// sale (has refundRecord instead) — whichever is present.
			const refundDetails =
				(s.refunds && s.refunds.length > 0 ? s.refunds[0] : null) ||
				s.refundRecord ||
				null;

			return {
				id: s.id,
				invoiceId: s.invoice?.id || null,
				invoiceNo: s.invoice?.invoiceNo || null,
				saleDate: s.invoice?.saleDate || null,
				createdAt: s.invoice?.createdAt || null,
				createdById: s.invoice?.user?.id || null,
				createdByName: s.invoice?.user?.fullName || null,
				createdByEmail: s.invoice?.user?.email || null,
				branchId: s.invoice?.branch?.id || null,
				branchName: s.invoice?.branch?.name || null,
				branchCode: s.invoice?.branch?.code || null,
				documentNo: s.documentNo,
				pnr: s.pnr,
				paxName: s.paxName,
				saleType: s.saleType || "AIRLINE",
				checkInDate: s.checkInDate || null,
				checkOutDate: s.checkOutDate || null,
				hotelName: s.hotelName || null,
				destinations: Array.isArray(s.destinations) ? s.destinations : [],
				// VAT: paxVat only applies to DOMESTIC routes; vatAmount is our 15% on profit
				routeType: s.routeType || null,
				paxVat: s.paxVat ?? 0,
				discount: s.discount ?? 0,
				vatAmount: s.vatAmount ?? 0,
				vendorId: s.vendorId || null,
				airlineId: s.airlineId || null,
				vendorServiceCharge: s.vendorServiceCharge ?? 0,
				vendorVat: s.vendorVat ?? 0,
				voidCharges: s.voidCharges ?? 0,
				companyServiceCharge: s.companyServiceCharge ?? 0,
				vendorName: s.vendor?.vendorName || null,
				vendorCategory: s.vendor?.category || null,
				vendorBalance: s.vendor?.account?.balance ?? null,
				airlineCode: s.airline?.airlineCode || null,
				airlineName: s.airline?.airlineName || null,
				paymentType: s.paymentType,
				paymentStatus: s.paymentStatus,
				// Money breakdown
				sellPrice,
				paidAmount,
				dueAmount,
				customerId: s.customerId || null,
				customerName: s.customer?.customerName || null,
				customerPhone: s.customer?.phone || null,
				customerBalance: s.customer?.account?.balance ?? null,
				// Cash / bank account context (whichever applies)
				cashAccountBalance: s.account?.balance ?? null,
				bankName: s.bank?.bankName || null,
				bankAccountBalance: s.bank?.account?.balance ?? null,
				// POS context (populated when paymentType = POS)
				posId: s.posId || null,
				posCardType: s.posCardType || null,
				posCommissionRate: s.posCommissionRate ?? null,
				posOrderAmount: s.posOrderAmount ?? null,
				posFee: s.posFee ?? null,
				posFeeVat: s.posFeeVat ?? null,
				posTerminalId: s.pos?.terminalId || null,
				posProviderName: s.pos?.providerName || null,
				posBankName: s.pos?.bank?.bankName || null,
				posAccountBalance: s.pos?.bank?.account?.balance ?? null,
				// Split payment breakdown, if PARTIAL
				paymentLegs: (s.payments || []).map(p => ({
					id: p.id,
					method: p.method,
					amount: p.amount,
					remarks: p.remarks,
					paymentDate: p.paymentDate,
					bankName: p.bank?.bankName || null,
					posId: p.pos?.id || null,
					posCardType: p.posCardType || null,
					posCommissionRate: p.posCommissionRate ?? null,
					posOrderAmount: p.posOrderAmount ?? null,
					posFee: p.posFee ?? null,
					posFeeVat: p.posFeeVat ?? null,
					posTerminalId: p.pos?.terminalId || null,
					posProviderName: p.pos?.providerName || null,
					posBankName: p.pos?.bank?.bankName || null,
					customerName: p.customer?.customerName || null,
					cashAccountBalance: p.account?.balance ?? null
				})),
				netPrice: s.netPrice,
				profit: s.profit,
				remarks: s.remarks,
				status: s.status,
				// Works for both the original sale (via refunds[]) and the
				// negative mirror sale (via refundRecord) — whichever applies.
				refund: refundDetails
					? {
						...refundDetails,
						syncNeeded: (syncState.get(refundDetails.id) || []).length > 0,
						syncChanges: syncState.get(refundDetails.id) || [],
					}
					: refundDetails
			};
		});

		res.json({
			success: true,
			data,
			summary: {
				totalNet: summarySales._sum.netPrice || 0,
				totalSell: summarySales._sum.sellPrice || 0,
				totalProfit: summary._sum.profit || 0
			}
		});
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to fetch sales invoices" });
	}
});

// GET /api/sales/:saleId/history
router.get("/:saleId/history", authenticate, async (req, res) => {
	const { saleId } = req.params;

	try {
		const sale = await prisma.sale.findUnique({
			where: { id: saleId },
			select: {
				id: true,
				documentNo: true,
				pnr: true,
				createdAt: true,
				updatedAt: true,
				updatedBy: true,
				invoice: {
					select: {
						invoiceNo: true,
						saleDate: true,
						user: {
							select: { id: true, fullName: true, email: true },
						},
					},
				},
			},
		});

		if (!sale) {
			return res.status(404).json({ success: false, error: "Sale not found" });
		}

		const editHistory = Array.isArray(sale.updatedBy) ? sale.updatedBy : [];

		const data = {
			saleId: sale.id,
			documentNo: sale.documentNo,
			pnr: sale.pnr,
			invoiceNo: sale.invoice?.invoiceNo || null,
			createdBy: {
				userId: sale.invoice?.user?.id || null,
				userName: sale.invoice?.user?.fullName || null,
				userEmail: sale.invoice?.user?.email || null,
				createdAt: sale.createdAt,
			},
			editCount: editHistory.length,
			edits: [...editHistory].sort(
				(a, b) => new Date(a.updatedAt) - new Date(b.updatedAt)
			), // most recent first
			lastEditedAt: sale.updatedAt,
		};

		res.status(200).json({ success: true, data });
	} catch (err) {
		console.error("Error fetching sale history:", err);
		res.status(500).json({ success: false, error: "Failed to fetch sale history" });
	}
});


/* ======================= SEARCH SALES BY DOCUMENT NO ======================= */
router.get("/search", authenticate, async (req, res) => {
	try {
		const { documentNo } = req.query;

		if (!documentNo) {
			return res.status(400).json({ success: false, error: "documentNo is required" });
		}

		const sales = await prisma.sale.findMany({
			where: {
				documentNo: { contains: documentNo, mode: "insensitive" },
			},
			orderBy: { createdAt: "desc" },
			include: {
				invoice: { select: { invoiceNo: true } },
				airline: { select: { airlineCode: true, airlineName: true } },
				vendor: {
					select: {
						vendorName: true,
						category: true,
						account: { select: { balance: true } }
					}
				},
				customer: {
					select: {
						customerName: true,
						customerType: true,
						phone: true,
						account: { select: { balance: true } }
					}
				},
				bank: { select: { bankName: true } }
			}
		});

		if (sales.length === 0) {
			return res.json({ success: true, data: [] });
		}

		/* A ticket with a VOID can never be refunded: remember which document numbers are void */
		const voidedBy = new Map(); // lower-case document no -> the void's invoice no
		for (const s of sales) {
			if (s.status === "VOID" && s.documentNo) voidedBy.set(s.documentNo.toLowerCase(), s.invoice?.invoiceNo || null);
		}

		/* Keep only latest sale per documentNo */
		const latestSaleByDoc = new Map();
		for (const sale of sales) {
			if (!latestSaleByDoc.has(sale.documentNo)) {
				latestSaleByDoc.set(sale.documentNo, sale);
			}
		}

		const data = Array.from(latestSaleByDoc.values()).map(s => ({
			id: s.id,
			documentNo: s.documentNo,
			pnr: s.pnr,
			paxName: s.paxName,
			netPrice: s.netPrice,
			sellPrice: s.sellPrice,
			profit: s.profit,
			// a ticket that has been voided shows as VOID whichever of its records was found
			status: voidedBy.has(String(s.documentNo || "").toLowerCase()) ? "VOID" : s.status,
			voided: voidedBy.has(String(s.documentNo || "").toLowerCase()),
			voidInvoiceNo: voidedBy.get(String(s.documentNo || "").toLowerCase()) ?? null,
			paymentType: s.paymentType,
			paymentStatus: s.paymentStatus,
			paidAmount: s.paidAmount,
			airlineCode: s.airline?.airlineCode || null,
			airlineName: s.airline?.airlineName || null,
			vendorName: s.vendor?.vendorName || null,
			vendorCategory: s.vendor?.category || null,
			vendorBalance: s.vendor?.account?.balance ?? null,
			customerId: s.customerId || null,
			customerName: s.customer?.customerName || null,
			customerType: s.customer?.customerType || null,
			customerPhone: s.customer?.phone || null,
			customerBalance: s.customer?.account?.balance ?? null,
			bankId: s.bankId || null,
			bankName: s.bank?.bankName || null,
			createdAt: s.createdAt
		}));

		res.json({ success: true, data });
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to search sales" });
	}
});


/* ======================= CHECK DUPLICATE DOCUMENT NO ======================= */
router.get("/check-document", authenticate, async (req, res) => {
	try {
		const { documentNo, excludeSaleId } = req.query;

		if (!documentNo || !documentNo.trim()) {
			return res.status(400).json({ success: false, error: "documentNo is required" });
		}

		const existing = await prisma.sale.findFirst({
			where: {
				documentNo: { equals: documentNo.trim(), mode: "insensitive" },
				...(excludeSaleId ? { id: { not: excludeSaleId } } : {}),
			},
			select: { id: true },
		});

		const exists = !!existing;
		const [voided] = await findVoidedDocuments([documentNo], excludeSaleId || null);

		res.json({
			success: true,
			exists,
			// the ticket has a VOID: it can't be sold again, refunded, or voided a second time
			voided: !!voided,
			voidInvoiceNo: voided?.invoiceNo || null,
			message: voided ? "Document is already void" : exists ? "Document already exists" : "Document does not exist",
		});
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to check document number" });
	}
});


/* ======================= GET CUSTOMER SALES (DUE / PARTIAL) ======================= */
router.get("/customerSales", authenticate, async (req, res) => {
	try {
		const { customerId, paymentStatus } = req.query;

		if (!customerId) {
			return res.status(400).json({ success: false, error: "customerId is required" });
		}
		const statusList = paymentStatus
			? paymentStatus.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
			: ["DUE", "PARTIAL"];

		const sales = await prisma.sale.findMany({
			where: {
				customerId,
				paymentStatus: { in: statusList },
			},
			orderBy: { createdAt: "desc" },
			include: {
				invoice: {
					select: {
						id: true,
						invoiceNo: true,
						saleDate: true
					}
				},
				airline: { select: { airlineCode: true, airlineName: true } },
				vendor: {
					select: {
						vendorName: true,
						category: true,
						account: { select: { balance: true } }
					}
				},
				customer: {
					select: {
						customerName: true,
						phone: true,
						account: { select: { balance: true } }
					}
				},
				bank: {
					select: {
						id: true,
						bankName: true,
						accountNumber: true,
						branch: { select: { name: true } }
					}
				},
				payments: {
					select: {
						id: true,
						method: true,
						amount: true,
						paymentDate: true,
						remarks: true,
						posId: true,
						posCardType: true,
						posCommissionRate: true, posOrderAmount: true, posFee: true, posFeeVat: true
					},
					orderBy: { paymentDate: "asc" }
				},
				refunds: {
					select: {
						id: true,
						netRefundToCustomer: true,
						refundDate: true,
					}
				}
			}
		});

		const data = sales
			.filter((s) => !s.refundRecordId)
			.map((s) => {
				const refund = s.refunds && s.refunds.length > 0 ? s.refunds[0] : null;

				const originalDueAmount = s.sellPrice - (s.paidAmount || 0);
				const netRefundToCustomer = refund ? Number(refund.netRefundToCustomer || 0) : 0;
				const dueAmount = originalDueAmount - netRefundToCustomer;

				return {
					id: s.id,
					invoiceId: s.invoice?.id || null,
					invoiceNo: s.invoice?.invoiceNo || null,
					saleDate: s.invoice?.saleDate || null,
					documentNo: s.documentNo,
					pnr: s.pnr,
					paxName: s.paxName,
					netPrice: s.netPrice,
					sellPrice: s.sellPrice,
					profit: s.profit,
					status: s.status,
					paymentType: s.paymentType,
					paymentStatus: s.paymentStatus,
					paidAmount: s.paidAmount,
					dueAmount,
					isRefunded: !!refund,
					refundedAmount: netRefundToCustomer,
					remarks: s.remarks,
					airlineCode: s.airline?.airlineCode || null,
					airlineName: s.airline?.airlineName || null,
					vendorName: s.vendor?.vendorName || null,
					vendorCategory: s.vendor?.category || null,
					vendorBalance: s.vendor?.account?.balance ?? null,
					customerName: s.customer?.customerName || null,
					customerPhone: s.customer?.phone || null,
					customerBalance: s.customer?.account?.balance ?? null,
					bank: s.bank
						? {
							id: s.bank.id,
							bankName: s.bank.bankName,
							accountNumber: s.bank.accountNumber,
							branchName: s.bank.branch?.name || null
						}
						: null,
					payments: s.payments,
					createdAt: s.createdAt
				};
			})
			.filter((s) => s.dueAmount > 0);

		res.json({ success: true, data });
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to fetch customer sales" });
	}
});

/* ======================= VAT REPORT ======================= */
const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

// Tabby / Tamara take their fee (6.99% + 1.5 SAR) plus 15% VAT on that fee out of the order
// amount, so a sale paid through them is saved at the NET amount that is left. The fee is
// not stored, so it is worked out from that net amount (same reverse calculation as the
// Sales Report's Tabby columns): order = (net + 1.5 x 1.15) / (1 - 6.99% x 1.15).
const TABBY_FEE_RATE = 0.0699;
const TABBY_FIXED_FEE = 1.5;
const TABBY_VAT_RATE = 0.15;
const tabbyFromNet = (netAmount) => {
	const net = Math.abs(Number(netAmount) || 0);
	const order = round2((net + TABBY_FIXED_FEE * (1 + TABBY_VAT_RATE)) / (1 - TABBY_FEE_RATE * (1 + TABBY_VAT_RATE)));
	const fee = round2(order * TABBY_FEE_RATE + TABBY_FIXED_FEE);
	const vat = round2((order * TABBY_FEE_RATE + TABBY_FIXED_FEE) * TABBY_VAT_RATE);
	return { orderAmount: order, fee, vat, totalDeduction: round2(fee + vat) };
};

router.get("/vat-report", authenticate, async (req, res) => {
	try {
		const { dateFrom, dateTo, tz } = req.query;
		const permissions = req.user.permissions || [];

		const scopeFilter = permissions.includes("SALE_VIEW_ALL")
			? null
			: permissions.includes("SALE_VIEW_BRANCH")
				? { invoice: { branchId: req.user.branchId || null } }
				: { invoice: { userId: req.user.id } };

		const dateRangeFilter = (() => {
			if (!dateFrom && !dateTo) return null;
			const range = {};
			const fromRange = localDayRangeToUtc(dateFrom, tz);
			if (fromRange) range.gte = fromRange.start;
			const toRange = localDayRangeToUtc(dateTo, tz);
			if (toRange) range.lte = toRange.end;
			return Object.keys(range).length ? range : null;
		})();

		// Purchasing/Selling totals — real sales only, never the internal
		// negative-mirror row a refund creates to balance the ledger. Refunds
		// are reported as their own explicit line below instead of being
		// silently netted into these totals. Filtered by status rather than
		// refundRecordId: null — Prisma's Mongo connector doesn't reliably
		// match { refundRecordId: null } against documents where the field
		// is simply absent (as opposed to explicitly stored null), so it
		// matched nothing at all; every negative mirror is always status
		// REFUNDED, which is a reliable substitute.
		const saleFilters = [{ status: { notIn: ["REFUNDED", "VOID"] } }];
		if (scopeFilter) saleFilters.push(scopeFilter);
		if (dateRangeFilter) saleFilters.push({ invoice: { saleDate: dateRangeFilter } });
		const saleWhere = { AND: saleFilters };

		// Refunds — same scope (reached via the original sale's invoice),
		// dated by when the REFUND itself happened, not the original sale.
		const refundFilters = [];
		if (scopeFilter) refundFilters.push({ sale: scopeFilter });
		if (dateRangeFilter) refundFilters.push({ refundDate: dateRangeFilter });
		const refundWhere = refundFilters.length > 0 ? { AND: refundFilters } : {};

		const [saleAggregate, sales, refunds] = await Promise.all([
			prisma.sale.aggregate({
				where: saleWhere,
				_sum: { netPrice: true, sellPrice: true },
				_count: { _all: true },
			}),
			prisma.sale.findMany({
				where: saleWhere,
				orderBy: { createdAt: "desc" },
				select: {
					id: true,
					documentNo: true,
					paxName: true,
					status: true,
					paymentType: true,
					routeType: true,
					netPrice: true,
					sellPrice: true,
					vendor: { select: { vendorName: true } },
					invoice: { select: { invoiceNo: true, saleDate: true } },
					// Tabby/Tamara fee: needs the customer type (plain CREDIT sale) or the credit leg (PARTIAL)
					customer: { select: { customerType: true } },
					// POS machine fee + the VAT charged on it (stored with the payment once the VAT is deducted)
					posOrderAmount: true,
					posFee: true,
					posFeeVat: true,
					payments: { select: { method: true, amount: true, posOrderAmount: true, posFee: true, posFeeVat: true, customer: { select: { customerType: true } } } },
				},
			}),
			// Prisma can't _sum a field reached through a relation (refund ->
			// sale -> profit), so the original sale's profit is pulled in here
			// per refund and summed in JS below instead of via aggregate().
			prisma.refund.findMany({
				where: refundWhere,
				orderBy: { refundDate: "desc" },
				select: {
					id: true,
					refundDate: true,
					netRefundToCustomer: true,
					refundReason: true,
					sale: {
						select: {
							documentNo: true,
							profit: true,
							invoice: { select: { invoiceNo: true } },
						},
					},
				},
			}),
		]);

		// VOID sales (tickets cancelled with the vendor) are not sales, but they carry real VAT:
		// the 15% on the vendor's service charges (input VAT) and on our own service
		// charges (output VAT). Reported on their own, with the same scope + date filters.
		const voidFilters = [{ status: "VOID" }];
		if (scopeFilter) voidFilters.push(scopeFilter);
		if (dateRangeFilter) voidFilters.push({ invoice: { saleDate: dateRangeFilter } });
		const voidRows = await prisma.sale.findMany({
			where: { AND: voidFilters },
			select: { vendorServiceCharge: true, vendorVat: true, voidCharges: true, companyServiceCharge: true, vatAmount: true },
		});
		const sumVoid = (key) => round2(voidRows.reduce((a, v) => a + Number(v[key] || 0), 0));
		const voids = {
			count: voidRows.length,
			vendorServiceCharge: sumVoid("vendorServiceCharge"),
			vendorVat: sumVoid("vendorVat"),
			voidCharges: sumVoid("voidCharges"),
			companyServiceCharge: sumVoid("companyServiceCharge"),
			companyVat: sumVoid("vatAmount"),
		};

		const totalNet = Number(saleAggregate._sum.netPrice || 0);
		const totalSell = Number(saleAggregate._sum.sellPrice || 0);

		// The refund "amount" for VAT purposes is the ORIGINAL sale's profit
		// (what VAT was actually charged on via the margin scheme), not the
		// cash netRefundToCustomer paid back to the traveler — refund fees/
		// service charges make those two figures diverge, and it's the
		// profit that determines how much VAT needs to be reversed.
		const totalRefund = refunds.reduce((sum, r) => sum + Number(r.sale?.profit || 0), 0);

		// Exclusive 15% — added on top of each total, not extracted from
		// within it.
		const purchasingVat = round2(totalNet * 0.15);
		const sellingVat = round2(totalSell * 0.15);
		const refundVat = round2(totalRefund * 0.15);
		// What's actually owed: VAT collected on sales, minus VAT already
		// paid on purchases, minus VAT that must be given back on refunds.
		const payableVat = round2(sellingVat - purchasingVat - refundVat);

		// Fee + VAT paid to Tabby/Tamara on the sales in this period (input VAT we can claim back).
		// A whole sale paid to a Tabby/Tamara customer on credit, or the credit leg of a split sale.
		const tabby = { count: 0, orderAmount: 0, fee: 0, vat: 0, totalDeduction: 0 };
		for (const s of sales) {
			const nets = [];
			if (s.paymentType === "CREDIT" && s.customer?.customerType === "TABBY_OR_TAMARA") nets.push(s.sellPrice);
			if (s.paymentType === "PARTIAL") {
				for (const p of s.payments || []) {
					if (p.method === "CREDIT" && p.customer?.customerType === "TABBY_OR_TAMARA") nets.push(p.amount);
				}
			}
			if (nets.length) tabby.count += 1;
			for (const net of nets) {
				const t = tabbyFromNet(net);
				tabby.orderAmount += t.orderAmount;
				tabby.fee += t.fee;
				tabby.vat += t.vat;
				tabby.totalDeduction += t.totalDeduction;
			}
		}
		for (const k of ["orderAmount", "fee", "vat", "totalDeduction"]) tabby[k] = round2(tabby[k]);

		// Commission + the 15% VAT on it taken by the POS machines on the sales in this period (input VAT we can
		// claim back): a whole POS sale, or the POS leg(s) of a split sale. Only payments that have the VAT stored
		// count; `pending` = POS payments still commission-only (they need "Sync fee + VAT" in Edit Payment).
		const pos = { count: 0, orderAmount: 0, fee: 0, vat: 0, totalDeduction: 0, pending: 0 };
		for (const s of sales) {
			const parts = [];
			if (s.paymentType === "POS") parts.push(s);
			if (s.paymentType === "PARTIAL") for (const p of s.payments || []) if (p.method === "POS") parts.push(p);
			let counted = false;
			for (const x of parts) {
				if (x.posFee != null && x.posFeeVat != null) {
					pos.orderAmount += Number(x.posOrderAmount || 0);
					pos.fee += Number(x.posFee || 0);
					pos.vat += Number(x.posFeeVat || 0);
					counted = true;
				} else {
					pos.pending += 1;
				}
			}
			if (counted) pos.count += 1;
		}
		pos.totalDeduction = pos.fee + pos.vat;
		for (const k of ["orderAmount", "fee", "vat", "totalDeduction"]) pos[k] = round2(pos[k]);

		res.json({
			success: true,
			data: {
				totalNet: round2(totalNet),
				purchasingVat,
				totalSell: round2(totalSell),
				sellingVat,
				totalRefund: round2(totalRefund),
				refundVat,
				payableVat,
				// Sales on a ZERO_VAT route — same sales as the totals above, just the
				// ones whose route type is ZERO_VAT (non-KSA routes)
				zeroVat: (() => {
					const zero = sales.filter((s) => s.routeType === "ZERO_VAT");
					return {
						count: zero.length,
						totalSell: round2(zero.reduce((a, s) => a + Number(s.sellPrice || 0), 0)),
						totalNet: round2(zero.reduce((a, s) => a + Number(s.netPrice || 0), 0)),
					};
				})(),
				// Sales / purchases split by route type, each with its 15% VAT. The parts
				// are rounded in whole halalas and allocated so they add up EXACTLY to
				// sellingVat / purchasingVat (no stray cent between cards and footer).
				// OTHER = sales that have no route type saved.
				routes: (() => {
					const KEYS = ["ZERO_VAT", "DOMESTIC", "MIXED", "OTHER"];
					const b = Object.fromEntries(KEYS.map((k) => [k, { count: 0, totalSell: 0, totalNet: 0 }]));
					for (const s of sales) {
						const k = ["ZERO_VAT", "DOMESTIC", "MIXED"].includes(s.routeType) ? s.routeType : "OTHER";
						b[k].count += 1;
						b[k].totalSell += Number(s.sellPrice || 0);
						b[k].totalNet += Number(s.netPrice || 0);
					}
					const allocate = (field, totalVat) => {
						const target = Math.round(totalVat * 100);
						const parts = KEYS.map((k) => ({ k, raw: b[k][field] * 15 })); // value x 100 x 15%
						parts.forEach((p) => (p.cents = Math.floor(p.raw + 1e-9)));
						let rest = target - parts.reduce((a, p) => a + p.cents, 0);
						[...parts]
							.sort((x, y) => y.raw - y.cents - (x.raw - x.cents))
							.forEach((p) => {
								if (rest > 0) {
									p.cents += 1;
									rest -= 1;
								}
							});
						if (rest !== 0) parts[0].cents += rest; // safety net: never leave the parts off the total
						return Object.fromEntries(parts.map((p) => [p.k, p.cents / 100]));
					};
					const sellVat = allocate("totalSell", sellingVat);
					const netVat = allocate("totalNet", purchasingVat);
					return Object.fromEntries(
						KEYS.map((k) => {
							const totalProfit = round2(b[k].totalSell - b[k].totalNet);
							return [
								k,
								{
									count: b[k].count,
									totalSell: round2(b[k].totalSell),
									sellVat: sellVat[k],
									totalNet: round2(b[k].totalNet),
									netVat: netVat[k],
									totalProfit,
									// ZERO_VAT routes carry no sales/purchases VAT: their VAT is 15% of the
									// profit alone. Every other route's profit VAT is simply
									// sales VAT - purchases VAT (15% of sell - 15% of net = 15% of profit).
									profitVat: k === "ZERO_VAT" ? round2(totalProfit * 0.15) : round2(sellVat[k] - netVat[k]),
								},
							];
						}),
					);
				})(),
				tabby,
				pos,
					voids,
					saleCount: saleAggregate._count._all,
				refundCount: refunds.length,
				sales: sales.map((s) => ({
					id: s.id,
					documentNo: s.documentNo,
					paxName: s.paxName,
					status: s.status,
					paymentType: s.paymentType,
					routeType: s.routeType || null,
					netPrice: Number(s.netPrice || 0),
					sellPrice: Number(s.sellPrice || 0),
					vendorName: s.vendor?.vendorName || null,
					invoiceNo: s.invoice?.invoiceNo || null,
					saleDate: s.invoice?.saleDate || null,
				})),
				refunds: refunds.map((r) => ({
					id: r.id,
					refundDate: r.refundDate,
					netRefundToCustomer: Number(r.netRefundToCustomer || 0),
					originalProfit: Number(r.sale?.profit || 0),
					refundReason: r.refundReason,
					documentNo: r.sale?.documentNo || null,
					invoiceNo: r.sale?.invoice?.invoiceNo || null,
				})),
			},
		});
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to generate VAT report" });
	}
});

/* ======================= GET INVOICE BY ID ======================= */
router.get("/:invoiceId", authenticate, async (req, res) => {
	try {
		const invoice = await prisma.salesInvoice.findUnique({
			where: { id: req.params.invoiceId },
			include: {
				user: {
					select: { id: true, fullName: true, email: true }
				},
				branch: {
					select: { id: true, name: true, code: true }
				},
				sales: {
					include: {
						vendor: {
							select: {
								id: true,
								vendorName: true,
								category: true,
								vendorType: true,
								account: { select: { balance: true } },
							},
						},
						airline: {
							select: {
								id: true,
								airlineName: true,
								airlineCode: true,
								iataName: true,
								icao_code: true,
							},
						},
						customer: {
							select: {
								id: true,
								customerName: true,
								customerType: true,
								phone: true,
								contactPerson: true,
								account: { select: { balance: true } },
							},
						},
						// Bank for single BANK_TRANSFER sales
						bank: {
							select: {
								id: true,
								bankName: true,
								accountNumber: true,
								branch: { select: { id: true, name: true, code: true } },
								account: { select: { balance: true } },
							},
						},
						// POS terminal for single POS sales
						pos: {
							select: {
								id: true,
								terminalId: true,
								merchantId: true,
								providerName: true,
								commissionTypes: true,
								bank: {
									select: {
										id: true,
										bankName: true,
										accountNumber: true,
										branch: { select: { id: true, name: true, code: true } },
									},
								},
							},
						},
						// Payment legs for PARTIAL sales
						payments: {
							select: {
								id: true,
								method: true,
								posCardType: true,
								posCommissionRate: true, posOrderAmount: true, posFee: true, posFeeVat: true,
								pos: {
									select: {
										id: true,
										terminalId: true,
										providerName: true,
										commissionTypes: true,
										bank: { select: { id: true, bankName: true } },
									},
								},
								amount: true,
								paymentDate: true,
								remarks: true,
								bank: {
									select: {
										id: true,
										bankName: true,
										accountNumber: true,
										branch: { select: { id: true, name: true, code: true } },
									},
								},
								customer: {
									select: {
										id: true,
										customerName: true,
										customerType: true,
										phone: true,
									},
								},
							},
							orderBy: [{ paymentDate: "asc" }, { createdAt: "asc" }],
						},
						// Refund created FROM this sale (original sale side) — only
						// the summary fields needed to badge it, matching GET / (list).
						refunds: {
							select: {
								id: true,
								status: true,
								refundDate: true,
								netRefundToCustomer: true,
								refundType: true,
								refundReason: true,
								bank: { select: { bankName: true } },
							},
						},
						// Refund that CREATED this sale (negative mirror sale side)
						refundRecord: {
							select: {
								id: true,
								status: true,
								refundDate: true,
								netRefundToCustomer: true,
								refundType: true,
								refundReason: true,
								bank: { select: { bankName: true } },
							},
						},
					},
				},
			},
		});

		if (!invoice) {
			return res.status(404).json({ success: false, error: "Invoice not found" });
		}

		// By default (used by the Edit Sale form) refunded sales and their
		// negative mirrors are hidden — they're not editable. The internal
		// "View Invoice" staff page passes ?includeRefunded=true to see the
		// complete, unfiltered invoice instead.
		const includeRefunded = req.query.includeRefunded === "true";
		const activeSales = includeRefunded
			? invoice.sales
			: invoice.sales.filter(
				// an admin can edit a refunded original too (its negative sale stays hidden)
				(sale) => !sale.refundRecordId && (isAdminUser(req) || !sale.refunds || sale.refunds.length === 0)
			);
		const enrichedSales = activeSales.map((sale) => {
			const { refunds, refundRecord, ...saleWithoutRefunds } = sale;
			const refund = (refunds && refunds.length > 0 ? refunds[0] : null) || refundRecord || null;
			const pt = String(sale.paymentType).toUpperCase();
			let paymentSummary;

			if (pt === "CASH") {
				paymentSummary = {
					type: "CASH",
					label: "Cash",
					amount: sale.paidAmount,
				};
			} else if (pt === "BANK_TRANSFER") {
				paymentSummary = {
					type: "BANK_TRANSFER",
					label: "Bank Transfer",
					amount: sale.paidAmount,
					bankId: sale.bank?.id || null,
					bankName: sale.bank?.bankName || null,
					accountNo: sale.bank?.accountNumber || null,
				};
			} else if (pt === "POS") {
				paymentSummary = {
					type: "POS",
					label: "POS Machine",
					amount: sale.paidAmount,
					posId: sale.pos?.id || null,
					terminalId: sale.pos?.terminalId || null,
					providerName: sale.pos?.providerName || null,
					bankId: sale.pos?.bank?.id || null,
					bankName: sale.pos?.bank?.bankName || null,
					cardType: sale.posCardType || null,
					commissionRate: sale.posCommissionRate ?? null,
					orderAmount: sale.posOrderAmount ?? null,
					fee: sale.posFee ?? null,
					feeVat: sale.posFeeVat ?? null,
				};
			} else if (pt === "CREDIT") {
				paymentSummary = {
					type: "CREDIT",
					label: "Credit",
					amount: sale.sellPrice,
					paidAmount: sale.paidAmount,
					dueAmount: sale.sellPrice - sale.paidAmount,
					customerId: sale.customer?.id || null,
					customerName: sale.customer?.customerName || null,
				};
			} else if (pt === "PARTIAL") {
				const legs = (sale.payments || []).map((leg) => {
					const lm = String(leg.method).toUpperCase();
					return {
						id: leg.id,
						method: lm,
						amount: leg.amount,
						paymentDate: leg.paymentDate,
						remarks: leg.remarks || null,
						// bank fields — only populated for BANK_TRANSFER legs
						bankId: lm === "BANK_TRANSFER" ? (leg.bank?.id || null) : null,
						bankName: lm === "BANK_TRANSFER" ? (leg.bank?.bankName || null) : null,
						accountNo: lm === "BANK_TRANSFER" ? (leg.bank?.accountNumber || null) : null,
						// POS fields — only populated for POS legs
						posId: lm === "POS" ? (leg.pos?.id || null) : null,
						posCardType: lm === "POS" ? (leg.posCardType || null) : null,
						posCommissionRate: lm === "POS" ? (leg.posCommissionRate ?? null) : null,
						posOrderAmount: lm === "POS" ? posAmt(leg.posOrderAmount) : null,
						posFee: lm === "POS" ? posAmt(leg.posFee) : null,
						posFeeVat: lm === "POS" ? posAmt(leg.posFeeVat) : null,
						terminalId: lm === "POS" ? (leg.pos?.terminalId || null) : null,
						providerName: lm === "POS" ? (leg.pos?.providerName || null) : null,
						posBankName: lm === "POS" ? (leg.pos?.bank?.bankName || null) : null,
						// customer fields — only populated for CREDIT legs
						customerId: lm === "CREDIT" ? (leg.customer?.id || null) : null,
						customerName: lm === "CREDIT" ? (leg.customer?.customerName || null) : null,
					};
				});

				const comboKey = legs.map((l) => l.method).join("+");

				paymentSummary = {
					type: "PARTIAL",
					label: `Split (${legs.length} methods)`,
					combo: comboKey,
					legs,
					total: legs.reduce((s, l) => s + l.amount, 0),
				};
			} else {
				paymentSummary = { type: pt, label: pt, amount: sale.paidAmount };
			}

			return {
				...saleWithoutRefunds,
				paymentSummary,
				refund,
				// true for an original sale that has a refund (shown only to an admin in the edit form)
				isRefundedOriginal: !!(refunds && refunds.length > 0),
			};
		});

		res.json({
			success: true,
			data: {
				...invoice,
				sales: enrichedSales,
				salesCount: enrichedSales.length,
				createdById: invoice.user?.id || null,
				createdByName: invoice.user?.fullName || null,
				createdByEmail: invoice.user?.email || null,
				branchId: invoice.branch?.id || null,
				branchName: invoice.branch?.name || null,
				branchCode: invoice.branch?.code || null,
			},
		});
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to fetch invoice" });
	}
});

/* ======================= GET SALE BY ID ======================= */
router.get("/saleId/:saleId", authenticate, async (req, res) => {
	try {
		const sale = await prisma.sale.findUnique({
			where: { id: req.params.saleId },
			include: {
				invoice: true,
				airline: true,
				vendor: {
					include: {
						account: { select: { balance: true } }
					}
				},
				customer: {
					include: {
						account: { select: { balance: true } }
					}
				},
				refunds: {
					select: {
						id: true,
						netRefundToCustomer: true,
						refundDate: true,
					}
				}
			}
		});

		if (!sale) {
			return res.status(404).json({ success: false, error: "Sale not found" });
		}
		const refund = sale.refunds && sale.refunds.length > 0 ? sale.refunds[0] : null;

		const originalDueAmount = sale.sellPrice - (sale.paidAmount || 0);
		const netRefundToCustomer = refund ? Number(refund.netRefundToCustomer || 0) : 0;
		const dueAmount = originalDueAmount - netRefundToCustomer;

		res.json({
			success: true,
			data: {
				...sale,
				dueAmount,
				isRefunded: !!refund,
				refundedAmount: netRefundToCustomer,
			}
		});
	} catch (err) {
		console.error(err);
		res.status(500).json({ success: false, error: "Failed to fetch sale" });
	}
});

router.get("/invoice-no", authenticate, async (req, res) => {
	try {
		const { saleDate } = req.query;
		const date = saleDate ? new Date(saleDate) : new Date();

		const yy = String(date.getFullYear()).slice(-2);
		const key = `INV-AMD${yy}`;

		const counter = await prisma.invoiceCounter.findUnique({
			where: { key },
			select: { currentNumber: true },
		});

		const next = (counter?.currentNumber || 0) + 1;
		const invoiceNo = `${key}-${String(next).padStart(4, "0")}`;

		return res.json({ success: true, invoiceNo, reserved: false });
	} catch (err) {
		console.error(err);
		return res.status(500).json({ success: false, error: err.message });
	}
});

router.post("/", authenticate, async (req, res) => {
	const { saleDate, sales = [] } = req.body;

	// A void (status "VOID") is a ticket cancelled with the vendor — own validation + ledger
	if (Array.isArray(sales) && sales.some(isVoidLine)) return voidSales.create(req, res);

	if (!Array.isArray(sales) || sales.length === 0) {
		return res.status(400).json({ success: false, error: "At least one sale is required" });
	}

	try {
		/* ======================================================
		   1️⃣  VALIDATION PHASE
		====================================================== */
		for (const s of sales) {
			const net = Number(s.netPrice);
			const sell = Number(s.sellPrice);
			const paid = Number(s.paidAmount || 0);
			const vat = Number(s.vatAmount || 0);
			const paxVat = Number(s.paxVat || 0);
			const misc = Number(s.miscCharges || 0);
			const discount = Number(s.discount || 0);

			if (isNaN(net) || isNaN(sell)) throw new Error("netPrice and sellPrice must be numbers");
			if (net < 0 || sell < 0) throw new Error("Prices cannot be negative");
			if (paid < 0 || paid > sell) throw new Error("Invalid paidAmount");
			if (vat < 0 || paxVat < 0 || misc < 0 || discount < 0) throw new Error("Taxes/charges cannot be negative");

			resolveStay(s); // validates saleType + hotel dates
			resolveVendorCharges(s, net);

			const pt = String(s.paymentType).toUpperCase();

			if (pt === "CREDIT" && !s.customerId)
				throw new Error("customerId required for CREDIT sales");

			if (pt === "BANK_TRANSFER" && !s.bankId)
				throw new Error("bankId required for BANK_TRANSFER sales");

			if (pt === "POS" && !s.posId)
				throw new Error("posId required for POS sales");

			if (pt === "PARTIAL") {
				if (!Array.isArray(s.paymentLegs) || s.paymentLegs.length === 0)
					throw new Error("paymentLegs array required for PARTIAL sales");

				for (const leg of s.paymentLegs) {
					const legMethod = String(leg.method || "").toUpperCase();
					if (!["CASH", "BANK_TRANSFER", "POS", "CREDIT"].includes(legMethod))
						throw new Error(`Invalid payment leg method: ${leg.method}`);
					if (!Number(leg.amount) || Number(leg.amount) <= 0)
						throw new Error("Each payment leg must have a positive amount");
					if (legMethod === "BANK_TRANSFER" && !leg.bankId)
						throw new Error("bankId required for BANK_TRANSFER leg");
					if (legMethod === "POS" && !leg.posId)
						throw new Error("posId required for POS leg");
					if (legMethod === "CREDIT" && !leg.customerId)
						throw new Error("customerId required for CREDIT leg");
				}
			}
		}

		/* ── The invoice's branch: the creator's own unless an admin picked another ── */
			const invoiceBranchId = await resolveInvoiceBranch(req, req.body.branchId, req.user.branchId || null);
			const invoiceAgentId = await resolveInvoiceAgent(req, req.body.agentId, req.user.id);

			/* ── A voided ticket (by document number) can't be sold again ── */
			const voidedDocs = await findVoidedDocuments(sales.map((s) => s.documentNo));
			if (voidedDocs.length) throw new Error(voidedMessage(voidedDocs[0]));

			/* ── Bulk-load related records ── */
		const vendorIds = [...new Set(sales.map(s => s.vendorId).filter(Boolean))];
		const vendors = vendorIds.length
			? await prisma.vendor.findMany({
				where: { id: { in: vendorIds } },
				include: { account: true },
			})
			: [];
		const vendorMap = Object.fromEntries(vendors.map(v => [v.id, v]));

		const customerIds = [...new Set([
			...sales
				.filter(s => String(s.paymentType).toUpperCase() === "CREDIT")
				.map(s => s.customerId),
			...sales.flatMap(s =>
				(s.paymentLegs || [])
					.filter(l => String(l.method).toUpperCase() === "CREDIT")
					.map(l => l.customerId)
			),
		].filter(Boolean))];

		const customers = customerIds.length
			? await prisma.customer.findMany({
				where: { id: { in: customerIds } },
				include: { account: true },
			})
			: [];
		const customerMap = Object.fromEntries(customers.map(c => [c.id, c]));

		const posIds = [...new Set([
			...sales
				.filter(s => String(s.paymentType).toUpperCase() === "POS")
				.map(s => s.posId),
			...sales.flatMap(s =>
				(s.paymentLegs || [])
					.filter(l => String(l.method).toUpperCase() === "POS")
					.map(l => l.posId)
			),
		].filter(Boolean))];

		const posList = posIds.length
			? await prisma.pos.findMany({ where: { id: { in: posIds } } })
			: [];
		const posMap = Object.fromEntries(posList.map(p => [p.id, p]));

		const bankIds = [...new Set([
			...sales
				.filter(s => String(s.paymentType).toUpperCase() === "BANK_TRANSFER")
				.map(s => s.bankId),
			...sales.flatMap(s =>
				(s.paymentLegs || [])
					.filter(l => String(l.method).toUpperCase() === "BANK_TRANSFER")
					.map(l => l.bankId)
			),
			...posList.map(p => p.bankId),
		].filter(Boolean))];

		const banks = bankIds.length
			? await prisma.bank.findMany({
				where: { id: { in: bankIds } },
				include: { account: true },
			})
			: [];
		const bankMap = Object.fromEntries(banks.map(b => [b.id, b]));

		/* ── Validate vendor credit balance ── */
		for (const s of sales) {
			const vendor = vendorMap[s.vendorId];
			if (!vendor) throw new Error(`Vendor not found: ${s.vendorId}`);

			if (vendor.category === "CREDIT") {
				const net = Number(s.netPrice || 0);
				const balance = Number(vendor.account?.balance || 0);

				if (net > balance) {
					throw new Error(
						`Insufficient balance for vendor "${vendor.vendorName}". Available: ${balance}, Required: ${net}`
					);
				}
			}
		}
		const businessDate = saleDate ? new Date(saleDate) : new Date();

		const result = await prisma.$transaction(async (tx) => {
			/* ── Invoice ── */
			const invoiceNo = await generateNextSalesInvoiceNo(tx, businessDate);

			const invoice = await tx.salesInvoice.create({
				data: {
					invoiceNo,
					saleDate: businessDate,
					userId: invoiceAgentId,
					branchId: invoiceBranchId,
				},
			});

			let cashAccount = null;
			const getCashAccount = async () => {
				if (cashAccount) return cashAccount;

				cashAccount = await tx.account.findFirst({
					where: { type: "CASH" },
				});

				if (!cashAccount) {
					cashAccount = await tx.account.create({
						data: {
							name: "Cash Account",
							type: "CASH",
							balance: 0,
						},
					});
				}

				return cashAccount;
			};
			const creditBank = async (bankId, amount, saleId, label) => {
				const bank = bankMap[bankId];
				if (!bank) throw new Error(`Bank not found: ${bankId}`);

				await tx.ledgerEntry.create({
					data: {
						accountId: bank.account.id,
						entryType: "PAYMENT",
						debit: 0,
						credit: amount,
						transactionDate: businessDate,
						saleId,
						invoiceId: invoice.id,
						remarks: `${label} - Invoice ${invoiceNo}`,
					},
				});

				await tx.account.update({
					where: { id: bank.account.id },
					data: { balance: { increment: amount } },
				});
			};
			const creditCash = async (amount, saleId, label) => {
				const cash = await getCashAccount();

				await tx.ledgerEntry.create({
					data: {
						accountId: cash.id,
						entryType: "PAYMENT",
						debit: 0,
						credit: amount,
						transactionDate: businessDate,
						saleId,
						invoiceId: invoice.id,
						remarks: `${label} - Invoice ${invoiceNo}`,
					},
				});

				await tx.account.update({
					where: { id: cash.id },
					data: { balance: { increment: amount } },
				});
			};

			// A POS leg/sale credits whichever bank account the terminal is linked to.
			const creditPos = async (posId, amount, saleId, label) => {
				const pos = posMap[posId];
				if (!pos) throw new Error(`POS terminal not found: ${posId}`);
				await creditBank(pos.bankId, amount, saleId, label);
			};

			const creditCustomer = async (customerId, saleAmount, paidNow, saleId, label) => {
				const cust = customerMap[customerId];
				if (!cust) throw new Error(`Customer not found: ${customerId}`);

				await tx.ledgerEntry.create({
					data: {
						accountId: cust.account.id,
						entryType: "SALE",
						debit: saleAmount,
						credit: 0,
						transactionDate: businessDate,
						saleId,
						invoiceId: invoice.id,
						remarks: `${label} - Invoice ${invoiceNo}`,
					},
				});

				if (paidNow > 0) {
					await tx.ledgerEntry.create({
						data: {
							accountId: cust.account.id,
							entryType: "PAYMENT",
							debit: 0,
							credit: paidNow,
							transactionDate: businessDate,
							saleId,
							invoiceId: invoice.id,
							remarks: `Payment received - Invoice ${invoiceNo}`,
						},
					});
				}

				const netReceivable = saleAmount - paidNow;

				await tx.account.update({
					where: { id: cust.account.id },
					data: { balance: { increment: netReceivable } },
				});
			};

			const processPartialWithCredit = async (s, sale, sell, creditLeg) => {
				const cust = customerMap[creditLeg.customerId];
				if (!cust) throw new Error(`Customer not found: ${creditLeg.customerId}`);

				// 1) Book the FULL sell price as a single SALE debit
				await tx.ledgerEntry.create({
					data: {
						accountId: cust.account.id,
						entryType: "SALE",
						debit: sell,
						credit: 0,
						transactionDate: businessDate,
						saleId: sale.id,
						invoiceId: invoice.id,
						remarks: `Partial sale (full invoice amount) - Invoice ${invoiceNo}`,
					},
				});

				let totalPaidNow = 0;

				for (const leg of s.paymentLegs) {
					const legMethod = String(leg.method).toUpperCase();
					const legAmount = Number(leg.amount);

					await tx.salePayment.create({
						data: {
							saleId: sale.id,
							method: legMethod,
							amount: legAmount,
							bankId: legMethod === "BANK_TRANSFER" ? (leg.bankId || null) : null,
							posId: legMethod === "POS" ? (leg.posId || null) : null,
							posCardType: legMethod === "POS" ? (leg.posCardType || null) : null,
							posCommissionRate: legMethod === "POS" ? (leg.posCommissionRate ?? null) : null,
							posOrderAmount: legMethod === "POS" ? posAmt(leg.posOrderAmount) : null,
							posFee: legMethod === "POS" ? posAmt(leg.posFee) : null,
							posFeeVat: legMethod === "POS" ? posAmt(leg.posFeeVat) : null,
							accountId: legMethod === "CASH" ? (await getCashAccount()).id : null,
							customerId: legMethod === "CREDIT" ? (leg.customerId || null) : null,
							remarks: leg.remarks || null,
							paymentDate: businessDate,
						},
					});

					if (legMethod === "CASH") {
						await creditCash(legAmount, sale.id, "Partial cash payment received");

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId: sale.id,
								invoiceId: invoice.id,
								remarks: `Cash payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					} else if (legMethod === "BANK_TRANSFER") {
						await creditBank(leg.bankId, legAmount, sale.id, "Partial bank transfer received");

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId: sale.id,
								invoiceId: invoice.id,
								remarks: `Bank transfer payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					} else if (legMethod === "POS") {
						await creditPos(leg.posId, legAmount, sale.id, "Partial POS payment received");

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId: sale.id,
								invoiceId: invoice.id,
								remarks: `POS payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					}
				}
				await tx.account.update({
					where: { id: cust.account.id },
					data: { balance: { increment: sell - totalPaidNow } },
				});
			};

			/* ── Process each sale ── */
			for (const s of sales) {
				const vendor = vendorMap[s.vendorId];
				const net = Number(s.netPrice);
				const sell = Number(s.sellPrice);
				const paid = Number(s.paidAmount || 0);
				const vatAmt = Number(s.vatAmount || 0);
				const profit = sell - net ;
				const pt = String(s.paymentType).toUpperCase();
				const partialCreditLeg = pt === "PARTIAL"
					? s.paymentLegs.find(l => String(l.method).toUpperCase() === "CREDIT")
					: null;
				const saleCustomerId = pt === "PARTIAL"
					? (partialCreditLeg?.customerId || null)
					: (s.customerId || null);

				/* ── Create sale record ── */
				const sale = await tx.sale.create({
					data: {
						invoiceId: invoice.id,
						airlineId: s.airlineId,
						vendorId: s.vendorId,
						customerId: saleCustomerId,
						bankId: pt === "BANK_TRANSFER" ? (s.bankId || null) : null,
						posId: pt === "POS" ? (s.posId || null) : null,
						posCardType: pt === "POS" ? (s.posCardType || null) : null,
						posCommissionRate: pt === "POS" ? (s.posCommissionRate ?? null) : null,
						posOrderAmount: pt === "POS" ? posAmt(s.posOrderAmount) : null,
						posFee: pt === "POS" ? posAmt(s.posFee) : null,
						posFeeVat: pt === "POS" ? posAmt(s.posFeeVat) : null,
						accountId: pt === "CASH" ? (await getCashAccount()).id : null,
						documentNo: s.documentNo || null,
						pnr: s.pnr || null,
						routeType: s.routeType || null,
						tripType: ["HOTEL", "INSURANCE"].includes(String(s.saleType || "").toUpperCase()) ? null : (s.tripType || "Oneway"),
						departureDate: s.departureDate ? new Date(s.departureDate) : null,
						returnDate: s.returnDate ? new Date(s.returnDate) : null,
						...resolveStay(s),
						paxName: s.paxName || null,
						destinations: s.destinations || null,
						netPrice: net,
						sellPrice: sell,
						profit,
						vatAmount: Number(s.vatAmount || 0),
						paxVat: Number(s.paxVat || 0),
						miscCharges: Number(s.miscCharges || 0),
						discount: Number(s.discount || 0),
						...resolveVendorCharges(s, net),
						paidAmount: paid,
						paymentType: pt,
						paymentStatus: paid >= sell ? "PAID" : paid > 0 ? "PARTIAL" : "DUE",
						status: "COMPLETED",
						remarks: s.remarks || null,
					},
				});

				/* ── Vendor ledger entry (cost side) ── */
				const isDebitVendor = vendor.category === "DEBIT";

				await tx.ledgerEntry.create({
					data: {
						accountId: vendor.account.id,
						entryType: "SALE",
						debit: 0,
						credit: net,
						transactionDate: businessDate,
						saleId: sale.id,
						invoiceId: invoice.id,
						remarks: `Sale cost - Invoice ${invoiceNo}`,
					},
				});

				await tx.account.update({
					where: { id: vendor.account.id },
					data: { balance: { increment: isDebitVendor ? net : -net } },
				});

				/* ── Payment-side ledger entries ── */
				if (pt === "CASH") {
					await creditCash(paid, sale.id, "Cash payment received");
				} else if (pt === "BANK_TRANSFER") {
					await creditBank(s.bankId, paid, sale.id, "Bank transfer payment received");

					const remainingBT = sell - paid;
					if (remainingBT > 0 && s.customerId) {
						await creditCustomer(s.customerId, remainingBT, 0, sale.id, "Balance due after bank transfer");
					}
				} else if (pt === "POS") {
					const pos = posMap[s.posId];
					if (!pos) throw new Error(`POS terminal not found: ${s.posId}`);
					await creditBank(pos.bankId, paid, sale.id, "POS payment received");

					const remainingPos = sell - paid;
					if (remainingPos > 0 && s.customerId) {
						await creditCustomer(s.customerId, remainingPos, 0, sale.id, "Balance due after POS payment");
					}
				} else if (pt === "CREDIT") {
					await creditCustomer(s.customerId, sell, paid, sale.id, "Sale on credit");
				} else if (pt === "PARTIAL") {
					const creditLeg = partialCreditLeg;

					if (creditLeg) {
						await processPartialWithCredit(s, sale, sell, creditLeg);
					} else {
						for (const leg of s.paymentLegs) {
							const legMethod = String(leg.method).toUpperCase();
							const legAmount = Number(leg.amount);

							await tx.salePayment.create({
								data: {
									saleId: sale.id,
									method: legMethod,
									amount: legAmount,
									bankId: legMethod === "BANK_TRANSFER" ? (leg.bankId || null) : null,
										posId: legMethod === "POS" ? (leg.posId || null) : null,
										posCardType: legMethod === "POS" ? (leg.posCardType || null) : null,
										posCommissionRate: legMethod === "POS" ? (leg.posCommissionRate ?? null) : null,
										posOrderAmount: legMethod === "POS" ? posAmt(leg.posOrderAmount) : null,
										posFee: legMethod === "POS" ? posAmt(leg.posFee) : null,
										posFeeVat: legMethod === "POS" ? posAmt(leg.posFeeVat) : null,
										accountId: legMethod === "CASH" ? (await getCashAccount()).id : null,
										customerId: null,
										remarks: leg.remarks || null,
										paymentDate: businessDate,
									},
								});

								if (legMethod === "CASH") {
									await creditCash(legAmount, sale.id, "Partial cash payment received");
								} else if (legMethod === "BANK_TRANSFER") {
									await creditBank(
										leg.bankId,
										legAmount,
										sale.id,
										"Partial bank transfer received"
									);
								} else if (legMethod === "POS") {
									await creditPos(leg.posId, legAmount, sale.id, "Partial POS payment received");
								}
						}
					}
				}

			}
			const totals = await tx.sale.aggregate({
				where: { invoiceId: invoice.id },
				_sum: { netPrice: true, sellPrice: true, profit: true },
			});

			await tx.salesInvoice.update({
				where: { id: invoice.id },
				data: {
					totalNet: totals._sum.netPrice || 0,
					totalSell: totals._sum.sellPrice || 0,
					totalProfit: totals._sum.profit || 0,
				},
			});

			return invoice;
		}, { timeout: 50000 });

		return res.status(201).json({
			success: true,
			message: "Sales processed successfully",
			data: result,
		});
	} catch (err) {
		console.error(err);
		return res.status(400).json({ success: false, error: err.message });
	}
});

router.put("/:invoiceId", authenticate, async (req, res) => {
	const { invoiceId } = req.params;
	const { invoiceNo, saleDate, branchId: requestedBranchId, agentId: requestedAgentId, sales = [] } = req.body;

	if (!Array.isArray(sales)) {
		return res.status(400).json({ success: false, error: "sales must be an array" });
	}

	try {
		/* ======================================================
		   1️⃣  LOAD EXISTING INVOICE
		====================================================== */
		const existingInvoice = await prisma.salesInvoice.findUnique({
			where: { id: invoiceId },
			include: {
				sales: {
					include: {
						vendor: { include: { account: true } },
						customer: { include: { account: true } },
						bank: { include: { account: true } },
						payments: {                              // SalePayment legs
							include: {
								bank: { include: { account: true } },
								customer: { include: { account: true } },
							},
						},
						// Minimal selection just to detect whether this sale has
						// already been refunded (see editableSales filter below).
						refunds: {
							select: { id: true },
						},
					},
				},
			},
		});

		if (!existingInvoice) {
			return res.status(404).json({ success: false, error: "Invoice not found" });
		}
		if (existingInvoice.sales.some((s) => s.status === "VOID"))
			throw new Error("Void sales are edited from the Void tab");
		// A sale that was already refunded can still be corrected, but only by an admin (the refund is then
		// brought in line with "Sync now" on the refund). The negative refund sale itself is never edited here.
		const adminEdit = isAdminUser(req);
		const hasRefund = (s) => !!(s.refunds && s.refunds.length > 0);
		const editableSales = existingInvoice.sales.filter(
			(s) => !s.refundRecordId && (adminEdit || !hasRefund(s))
		);

		const saleMap = new Map(editableSales.map(s => [s.id, s]));

		for (const s of sales) {
			if (!s.id) throw new Error("Each sale must include 'id'");
			if (!saleMap.has(s.id)) {
				throw new Error(
					`Sale not found or not editable (a refunded sale can only be edited by an admin): ${s.id}`
				);
			}
			resolveStay(s, saleMap.get(s.id)); // validates saleType + hotel dates
		}
		// An admin can also change the invoice's branch here (nobody else can)
		const newBranchId = requestedBranchId ? await resolveInvoiceBranch(req, requestedBranchId, null) : null;
		// ... and its agent (the user who created it)
		const newAgentId = requestedAgentId ? await resolveInvoiceAgent(req, requestedAgentId, null) : null;

		// ... and so is changing a sale's document number to one that is voided
		const changedDocs = sales
			.filter((s) => {
				const before = String(saleMap.get(s.id)?.documentNo ?? "").trim().toLowerCase();
				const after = String(s.documentNo ?? "").trim().toLowerCase();
				return after && after !== before;
			})
			.map((s) => s.documentNo);
		const voidedDocs = await findVoidedDocuments(changedDocs);
		if (voidedDocs.length) throw new Error(voidedMessage(voidedDocs[0]));

		const payloadSaleIds = new Set(sales.map(s => s.id));
		// a refunded sale is never removed by leaving it out of an edit
		const deletedSales = editableSales.filter(s => !payloadSaleIds.has(s.id) && !hasRefund(s));

		/* ======================================================
		   3️⃣  PRE-LOAD ALL VENDORS / CUSTOMERS / BANKS / CASH
		====================================================== */
		const vendorIdSet = new Set();
		const customerIdSet = new Set();
		const bankIdSet = new Set();
		const posIdSet = new Set();
		existingInvoice.sales.forEach(s => {
			if (s.vendorId) vendorIdSet.add(s.vendorId);
			if (s.customerId) customerIdSet.add(s.customerId);
			if (s.bankId) bankIdSet.add(s.bankId);
			if (s.posId) posIdSet.add(s.posId);
			s.payments?.forEach(leg => {
				if (leg.customerId) customerIdSet.add(leg.customerId);
				if (leg.bankId) bankIdSet.add(leg.bankId);
				if (leg.posId) posIdSet.add(leg.posId);
			});
		});

		// Collect from incoming payload (for applying new entries)
		sales.forEach(s => {
			if (s.vendorId) vendorIdSet.add(s.vendorId);
			if (s.customerId) customerIdSet.add(s.customerId);
			if (s.bankId) bankIdSet.add(s.bankId);
			if (s.posId) posIdSet.add(s.posId);
			(s.paymentLegs || []).forEach(leg => {
				if (leg.customerId) customerIdSet.add(leg.customerId);
				if (leg.bankId) bankIdSet.add(leg.bankId);
				if (leg.posId) posIdSet.add(leg.posId);
			});
		});

		const posList = posIdSet.size
			? await prisma.pos.findMany({ where: { id: { in: [...posIdSet] } } })
			: [];
		posList.forEach(p => { if (p.bankId) bankIdSet.add(p.bankId); });
		const posMap = new Map(posList.map(p => [p.id, p]));

		const [vendors, customers, banks, existingCashAccount] = await Promise.all([
			vendorIdSet.size
				? prisma.vendor.findMany({ where: { id: { in: [...vendorIdSet] } }, include: { account: true } })
				: [],
			customerIdSet.size
				? prisma.customer.findMany({ where: { id: { in: [...customerIdSet] } }, include: { account: true } })
				: [],
			bankIdSet.size
				? prisma.bank.findMany({ where: { id: { in: [...bankIdSet] } }, include: { account: true } })
				: [],
			prisma.account.findFirst({ where: { type: "CASH" } }),
		]);

		const vendorMap = new Map(vendors.map(v => [v.id, v]));
		const customerMap = new Map(customers.map(c => [c.id, c]));
		const bankMap = new Map(banks.map(b => [b.id, b]));

		const businessDate = saleDate ? new Date(saleDate) : new Date();
		const dateChanged =
			new Date(existingInvoice.saleDate).getTime() !== businessDate.getTime();

		/* ======================================================
		   4️⃣  TRANSACTION
		====================================================== */
		const result = await prisma.$transaction(async (tx) => {

			/* ── Update invoice header ── */
			await tx.salesInvoice.update({
				where: { id: invoiceId },
				data: {
					invoiceNo,
					saleDate: businessDate,
					...(newBranchId ? { branchId: newBranchId } : {}),
					...(newAgentId ? { userId: newAgentId } : {}),
				},
			});

			/* ── In-memory balance tracking ── */
			const balances = new Map();
			const touchedAccounts = new Set();

			const seedBalance = (acc) => {
				if (acc && !balances.has(acc.id)) balances.set(acc.id, Number(acc.balance || 0));
			};

			// Seed from existing data
			existingInvoice.sales.forEach(s => {
				seedBalance(s.vendor?.account);
				seedBalance(s.customer?.account);
				seedBalance(s.bank?.account);
				s.payments?.forEach(leg => {
					seedBalance(leg.bank?.account);
					seedBalance(leg.customer?.account);
				});
			});

			// Seed from incoming (in case new entities are referenced)
			vendors.forEach(v => seedBalance(v.account));
			customers.forEach(c => seedBalance(c.account));
			banks.forEach(b => seedBalance(b.account));

			// Seed cash account (if it already exists)
			let cashAccount = existingCashAccount;
			if (cashAccount) seedBalance(cashAccount);

			const getBal = (id) => balances.get(id) || 0;
			const setBal = (id, v) => { balances.set(id, Number(v)); touchedAccounts.add(id); };
			const adjBal = (id, d) => setBal(id, getBal(id) + d);

			const getCashAccount = async () => {
				if (cashAccount) return cashAccount;

				cashAccount = await tx.account.create({
					data: { name: "Cash Account", type: "CASH", balance: 0 },
				});
				balances.set(cashAccount.id, 0);

				return cashAccount;
			};
			const applyBankPayment = async (bankId, amount, saleId) => {
				const bank = bankMap.get(bankId);
				if (!bank) throw new Error(`Bank not found: ${bankId}`);
				await tx.ledgerEntry.create({
					data: {
						accountId: bank.account.id, entryType: "PAYMENT",
						debit: 0, credit: amount,
						transactionDate: businessDate,
						saleId, invoiceId,
						remarks: `Bank transfer received - Invoice ${invoiceNo}`,
					},
				});
				adjBal(bank.account.id, amount);
			};

			/** Reverse a previous bank-received-payment (money out) */
			const reverseBankPayment = async (bankId, amount, saleId) => {
				const bank = bankMap.get(bankId);
				if (!bank) return;
				await tx.ledgerEntry.deleteMany({
					where: { saleId, accountId: bank.account.id, entryType: "PAYMENT" },
				});
				adjBal(bank.account.id, -amount);
			};

			/** Apply a POS-received-payment ledger entry (money in, credited to the POS's linked bank) */
			const applyPosPayment = async (posId, amount, saleId) => {
				const pos = posMap.get(posId);
				if (!pos) throw new Error(`POS terminal not found: ${posId}`);
				const bank = bankMap.get(pos.bankId);
				if (!bank) throw new Error(`Bank not found for POS: ${posId}`);
				await tx.ledgerEntry.create({
					data: {
						accountId: bank.account.id, entryType: "PAYMENT",
						debit: 0, credit: amount,
						transactionDate: businessDate,
						saleId, invoiceId,
						remarks: `POS payment received - Invoice ${invoiceNo}`,
					},
				});
				adjBal(bank.account.id, amount);
			};

			/** Reverse a previous POS-received-payment (money out) */
			const reversePosPayment = async (posId, amount, saleId) => {
				const pos = posMap.get(posId);
				if (!pos) return;
				const bank = bankMap.get(pos.bankId);
				if (!bank) return;
				await tx.ledgerEntry.deleteMany({
					where: { saleId, accountId: bank.account.id, entryType: "PAYMENT" },
				});
				adjBal(bank.account.id, -amount);
			};

			/** Apply a cash-received-payment ledger entry (money in) */
			const applyCashPayment = async (amount, saleId) => {
				const cash = await getCashAccount();
				await tx.ledgerEntry.create({
					data: {
						accountId: cash.id, entryType: "PAYMENT",
						debit: 0, credit: amount,
						transactionDate: businessDate,
						saleId, invoiceId,
						remarks: `Cash payment received - Invoice ${invoiceNo}`,
					},
				});
				adjBal(cash.id, amount);
			};

			/** Reverse a previous cash-received-payment (money out) */
			const reverseCashPayment = async (amount, saleId) => {
				if (!cashAccount) return;
				await tx.ledgerEntry.deleteMany({
					where: { saleId, accountId: cashAccount.id, entryType: "PAYMENT" },
				});
				adjBal(cashAccount.id, -amount);
			};

			/** Apply credit-sale + optional immediate payment entries */
			const applyCreditSale = async (customerId, saleAmount, paidNow, saleId) => {
				const cust = customerMap.get(customerId);
				if (!cust) throw new Error(`Customer not found: ${customerId}`);
				await tx.ledgerEntry.create({
					data: {
						accountId: cust.account.id, entryType: "SALE",
						debit: saleAmount, credit: 0,
						transactionDate: businessDate,
						saleId, invoiceId,
						remarks: `Sale on credit - Invoice ${invoiceNo}`,
					},
				});

				if (paidNow > 0) {
					await tx.ledgerEntry.create({
						data: {
							accountId: cust.account.id, entryType: "PAYMENT",
							debit: 0, credit: paidNow,
							transactionDate: businessDate,
							saleId, invoiceId,
							remarks: `Payment received - Invoice ${invoiceNo}`,
						},
					});
				}

				adjBal(cust.account.id, saleAmount - paidNow);
			};

			/** Reverse all credit entries for a sale on a customer account */
			const reverseCreditSale = async (customerId, oldSell, oldPaid, saleId) => {
				const cust = customerMap.get(customerId);
				if (!cust) return;
				await tx.ledgerEntry.deleteMany({
					where: { saleId, accountId: cust.account.id, entryType: { in: ["SALE", "PAYMENT"] } },
				});
				adjBal(cust.account.id, -(oldSell - oldPaid));
			};
			const applyPartialWithCredit = async (payload, saleId, creditLeg) => {
				const cust = customerMap.get(creditLeg.customerId);
				if (!cust) throw new Error(`Customer not found: ${creditLeg.customerId}`);

				const sell = Number(payload.sellPrice);

				// 1) Book the FULL sell price as a single SALE debit
				await tx.ledgerEntry.create({
					data: {
						accountId: cust.account.id,
						entryType: "SALE",
						debit: sell,
						credit: 0,
						transactionDate: businessDate,
						saleId, invoiceId,
						remarks: `Partial sale (full invoice amount) - Invoice ${invoiceNo}`,
					},
				});

				let totalPaidNow = 0;

				for (const leg of payload.paymentLegs) {
					const lm = String(leg.method).toUpperCase();
					const legAmount = Number(leg.amount);

					await tx.salePayment.create({
						data: {
							saleId,
							method: lm,
							amount: legAmount,
							bankId: lm === "BANK_TRANSFER" ? (leg.bankId || null) : null,
							posId: lm === "POS" ? (leg.posId || null) : null,
							posCardType: lm === "POS" ? (leg.posCardType || null) : null,
							posCommissionRate: lm === "POS" ? (leg.posCommissionRate ?? null) : null,
							posOrderAmount: lm === "POS" ? posAmt(leg.posOrderAmount) : null,
							posFee: lm === "POS" ? posAmt(leg.posFee) : null,
							posFeeVat: lm === "POS" ? posAmt(leg.posFeeVat) : null,
							accountId: lm === "CASH" ? (await getCashAccount()).id : null,
							customerId: lm === "CREDIT" ? (leg.customerId || null) : null,
							remarks: leg.remarks || null,
							paymentDate: businessDate,
						},
					});

					if (lm === "CASH") {
						await applyCashPayment(legAmount, saleId);

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId, invoiceId,
								remarks: `Cash payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					} else if (lm === "BANK_TRANSFER") {
						await applyBankPayment(leg.bankId, legAmount, saleId);

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId, invoiceId,
								remarks: `Bank transfer payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					} else if (lm === "POS") {
						await applyPosPayment(leg.posId, legAmount, saleId);

						await tx.ledgerEntry.create({
							data: {
								accountId: cust.account.id,
								entryType: "PAYMENT",
								debit: 0,
								credit: legAmount,
								transactionDate: businessDate,
								saleId, invoiceId,
								remarks: `POS payment against credit sale - Invoice ${invoiceNo}`,
							},
						});

						totalPaidNow += legAmount;
					}
				}

				adjBal(cust.account.id, sell - totalPaidNow);
			};
			const reversePartialWithCredit = async (sale, creditLeg) => {
				const cust = customerMap.get(creditLeg.customerId);
				if (!cust) return;
				await tx.ledgerEntry.deleteMany({
					where: { saleId: sale.id, accountId: cust.account.id, entryType: { in: ["SALE", "PAYMENT"] } },
				});

				let oldTotalPaidNow = 0;

				for (const leg of (sale.payments || [])) {
					const lm = String(leg.method).toUpperCase();
					const legAmount = Number(leg.amount);

					if (lm === "CASH") {
						await reverseCashPayment(legAmount, sale.id);
						oldTotalPaidNow += legAmount;
					} else if (lm === "BANK_TRANSFER" && leg.bankId) {
						await reverseBankPayment(leg.bankId, legAmount, sale.id);
						oldTotalPaidNow += legAmount;
					} else if (lm === "POS" && leg.posId) {
						await reversePosPayment(leg.posId, legAmount, sale.id);
						oldTotalPaidNow += legAmount;
					}
				}

				const oldSell = Number(sale.sellPrice);
				adjBal(cust.account.id, -(oldSell - oldTotalPaidNow));
			};

			for (const sale of deletedSales) {
				const net = Number(sale.netPrice);
				const sell = Number(sale.sellPrice);
				const paid = Number(sale.paidAmount || 0);
				const pt = String(sale.paymentType).toUpperCase();

				// Vendor reversal
				if (sale.vendor?.account) {
					const isDebit = sale.vendor.category === "DEBIT";
					await tx.ledgerEntry.deleteMany({
						where: { saleId: sale.id, accountId: sale.vendor.account.id, entryType: "SALE" },
					});
					adjBal(sale.vendor.account.id, isDebit ? -net : net);
				}

				// Payment-side reversal
				if (pt === "CASH") {
					await reverseCashPayment(paid, sale.id);
				}

				if (pt === "BANK_TRANSFER" && sale.bank?.account) {
					await reverseBankPayment(sale.bankId, paid, sale.id);
					if (sell - paid > 0 && sale.customer?.account) {
						await reverseCreditSale(sale.customerId, sell - paid, 0, sale.id);
					}
				}

				if (pt === "POS" && sale.posId) {
					await reversePosPayment(sale.posId, paid, sale.id);
					if (sell - paid > 0 && sale.customer?.account) {
						await reverseCreditSale(sale.customerId, sell - paid, 0, sale.id);
					}
				}

				if (pt === "CREDIT" && sale.customer?.account) {
					await reverseCreditSale(sale.customerId, sell, paid, sale.id);
				}

				if (pt === "PARTIAL") {
					const creditLeg = (sale.payments || []).find(
						l => String(l.method).toUpperCase() === "CREDIT"
					);

					if (creditLeg) {
						await reversePartialWithCredit(sale, creditLeg);
					} else {
						for (const leg of (sale.payments || [])) {
							const lm = String(leg.method).toUpperCase();
							if (lm === "CASH") {
								await reverseCashPayment(leg.amount, sale.id);
							}
							if (lm === "BANK_TRANSFER" && leg.bank?.account) {
								await reverseBankPayment(leg.bankId, leg.amount, sale.id);
							}
							if (lm === "POS" && leg.posId) {
								await reversePosPayment(leg.posId, leg.amount, sale.id);
							}
						}
					}
					await tx.salePayment.deleteMany({ where: { saleId: sale.id } });
				}

				await tx.sale.delete({ where: { id: sale.id } });
			}

			/* ══════════════════════════════════════════════════════
			   4.2  UPDATE EACH SALE IN PAYLOAD
			══════════════════════════════════════════════════════ */

			for (const payload of sales) {
				const current = saleMap.get(payload.id);

				const oldNet = Number(current.netPrice);
				const newNet = Number(payload.netPrice);
				const oldSell = Number(current.sellPrice);
				const newSell = Number(payload.sellPrice);
				const oldPaid = Number(current.paidAmount || 0);
				const newPaid = Number(payload.paidAmount || 0);

				if (isNaN(newNet) || isNaN(newSell)) throw new Error("Invalid prices");
				if (newNet < 0 || newSell < 0) throw new Error("Prices cannot be negative");
				if (newPaid < 0 || newPaid > newSell) throw new Error("Invalid paidAmount");

				const oldPt = String(current.paymentType).toUpperCase();
				const newPt = String(payload.paymentType || current.paymentType).toUpperCase();

				const vendorChanged = current.vendorId !== payload.vendorId;
				const customerChanged = (current.customerId || null) !== (payload.customerId || null);
				const bankChanged = (current.bankId || null) !== (payload.bankId || null);
				const posChanged = (current.posId || null) !== (payload.posId || null);
				const netChanged = oldNet !== newNet;
				const sellChanged = oldSell !== newSell;
				const paidChanged = oldPaid !== newPaid;
				const paymentTypeChanged = oldPt !== newPt;

				/* ── Validation ── */
				if (newPt === "CREDIT" && !payload.customerId)
					throw new Error("customerId required for CREDIT sales");
				if (newPt === "BANK_TRANSFER" && !payload.bankId)
					throw new Error("bankId required for BANK_TRANSFER sales");
				if (newPt === "POS" && !payload.posId)
					throw new Error("posId required for POS sales");
				if (newPt === "PARTIAL") {
					if (!Array.isArray(payload.paymentLegs) || payload.paymentLegs.length === 0)
						throw new Error("paymentLegs required for PARTIAL sales");
					for (const leg of payload.paymentLegs) {
						const lm = String(leg.method || "").toUpperCase();
						if (!["CASH", "BANK_TRANSFER", "POS", "CREDIT"].includes(lm))
							throw new Error(`Invalid payment leg method: ${leg.method}`);
						if (!Number(leg.amount) || Number(leg.amount) <= 0)
							throw new Error("Each payment leg must have a positive amount");
						if (lm === "BANK_TRANSFER" && !leg.bankId)
							throw new Error("bankId required for BANK_TRANSFER leg");
						if (lm === "POS" && !leg.posId)
							throw new Error("posId required for POS leg");
						if (lm === "CREDIT" && !leg.customerId)
							throw new Error("customerId required for CREDIT leg");
					}
				}

				/* ── VENDOR: handle change or net price change ── */
				if (vendorChanged) {
					// Reverse old vendor
					const oldVendor = vendorMap.get(current.vendorId);
					if (oldVendor?.account) {
						const isDebit = oldVendor.category === "DEBIT";
						await tx.ledgerEntry.deleteMany({
							where: { saleId: current.id, accountId: oldVendor.account.id, entryType: "SALE" },
						});
						adjBal(oldVendor.account.id, isDebit ? -oldNet : oldNet);
					}
					// Apply new vendor
					const newVendor = vendorMap.get(payload.vendorId);
					if (!newVendor?.account) throw new Error("Vendor not found");
					if (newVendor.category === "CREDIT" && newNet > getBal(newVendor.account.id))
						throw new Error(`Insufficient balance for vendor "${newVendor.vendorName}"`);
					const isDebit = newVendor.category === "DEBIT";
					await tx.ledgerEntry.create({
						data: {
							accountId: newVendor.account.id, entryType: "SALE",
							debit: 0,
							credit: newNet,
							transactionDate: businessDate, saleId: current.id, invoiceId,
							remarks: `Sale - Invoice ${invoiceNo}`,
						},
					});
					adjBal(newVendor.account.id, isDebit ? newNet : -newNet);

				} else if (netChanged) {
					// Same vendor, net changed — update ledger entry amount
					const vendor = vendorMap.get(current.vendorId);
					if (!vendor?.account) throw new Error("Vendor not found");
					if (vendor.category === "CREDIT" && (newNet - oldNet) > getBal(vendor.account.id))
						throw new Error(`Insufficient balance for vendor "${vendor.vendorName}"`);
					const isDebit = vendor.category === "DEBIT";
					await tx.ledgerEntry.updateMany({
						where: { saleId: current.id, accountId: vendor.account.id, entryType: "SALE" },
						data: {
							debit: 0,
							credit: newNet,
							transactionDate: businessDate
						},
					});
					adjBal(vendor.account.id, isDebit ? (newNet - oldNet) : -(newNet - oldNet));

				} else if (dateChanged) {
					const vendor = vendorMap.get(current.vendorId);
					if (vendor?.account) {
						await tx.ledgerEntry.updateMany({
							where: { saleId: current.id, accountId: vendor.account.id, entryType: "SALE" },
							data: { transactionDate: businessDate },
						});
					}
				}
				const paymentSideChanged =
					paymentTypeChanged || sellChanged || paidChanged || customerChanged || bankChanged || posChanged ||
					(newPt === "PARTIAL"); // always re-sync partial legs

				if (paymentSideChanged) {
					/* ── REVERSE OLD payment side ── */
					if (oldPt === "CASH") {
						await reverseCashPayment(oldPaid, current.id);
					}

					if (oldPt === "BANK_TRANSFER" && current.bankId) {
						await reverseBankPayment(current.bankId, oldPaid, current.id);
						const oldRemainingBT = oldSell - oldPaid;
						if (oldRemainingBT > 0 && current.customerId) {
							await reverseCreditSale(current.customerId, oldRemainingBT, 0, current.id);
						}
					}

					if (oldPt === "POS" && current.posId) {
						await reversePosPayment(current.posId, oldPaid, current.id);
						const oldRemainingPos = oldSell - oldPaid;
						if (oldRemainingPos > 0 && current.customerId) {
							await reverseCreditSale(current.customerId, oldRemainingPos, 0, current.id);
						}
					}

					if (oldPt === "CREDIT" && current.customerId) {
						await reverseCreditSale(current.customerId, oldSell, oldPaid, current.id);
					}

					if (oldPt === "PARTIAL") {
						const oldCreditLeg = (current.payments || []).find(
							l => String(l.method).toUpperCase() === "CREDIT"
						);

						if (oldCreditLeg) {
							await reversePartialWithCredit(current, oldCreditLeg);
						} else {
							for (const leg of (current.payments || [])) {
								const lm = String(leg.method).toUpperCase();
								if (lm === "CASH") {
									await reverseCashPayment(leg.amount, current.id);
								}
								if (lm === "BANK_TRANSFER" && leg.bankId) {
									await reverseBankPayment(leg.bankId, leg.amount, current.id);
								}
								if (lm === "POS" && leg.posId) {
									await reversePosPayment(leg.posId, leg.amount, current.id);
								}
							}
						}
						// Delete all old SalePayment legs
						await tx.salePayment.deleteMany({ where: { saleId: current.id } });
					}

					/* ── APPLY NEW payment side ── */
					if (newPt === "CASH") {
						await applyCashPayment(newPaid, current.id);
					}

					else if (newPt === "BANK_TRANSFER") {
						await applyBankPayment(payload.bankId, newPaid, current.id);
						const remainingBT = newSell - newPaid;
						if (remainingBT > 0 && payload.customerId) {
							await applyCreditSale(payload.customerId, remainingBT, 0, current.id);
						}
					}

					else if (newPt === "POS") {
						await applyPosPayment(payload.posId, newPaid, current.id);
						const remainingPos = newSell - newPaid;
						if (remainingPos > 0 && payload.customerId) {
							await applyCreditSale(payload.customerId, remainingPos, 0, current.id);
						}
					}

					else if (newPt === "CREDIT") {
						await applyCreditSale(payload.customerId, newSell, newPaid, current.id);
					}

					else if (newPt === "PARTIAL") {
						const newCreditLeg = payload.paymentLegs.find(
							l => String(l.method).toUpperCase() === "CREDIT"
						);

						if (newCreditLeg) {
							await applyPartialWithCredit(payload, current.id, newCreditLeg);
						} else {
							for (const leg of payload.paymentLegs) {
								const lm = String(leg.method).toUpperCase();
								const legAmount = Number(leg.amount);

								// Persist SalePayment leg record
								await tx.salePayment.create({
									data: {
										saleId: current.id,
										method: lm,
										amount: legAmount,
										bankId: lm === "BANK_TRANSFER" ? (leg.bankId || null) : null,
										posId: lm === "POS" ? (leg.posId || null) : null,
										posCardType: lm === "POS" ? (leg.posCardType || null) : null,
										posCommissionRate: lm === "POS" ? (leg.posCommissionRate ?? null) : null,
										posOrderAmount: lm === "POS" ? posAmt(leg.posOrderAmount) : null,
										posFee: lm === "POS" ? posAmt(leg.posFee) : null,
										posFeeVat: lm === "POS" ? posAmt(leg.posFeeVat) : null,
										accountId: lm === "CASH" ? (await getCashAccount()).id : null,
										customerId: null,
										remarks: leg.remarks || null,
										paymentDate: businessDate,
									},
								});

								if (lm === "CASH") {
									await applyCashPayment(legAmount, current.id);
								}

								if (lm === "BANK_TRANSFER") {
									await applyBankPayment(leg.bankId, legAmount, current.id);
								}

								if (lm === "POS") {
									await applyPosPayment(leg.posId, legAmount, current.id);
								}
							}
						}
					}
				} else if (dateChanged) {
					await tx.ledgerEntry.updateMany({
							// (a refund keeps its own date: its ledger entries are not moved with the invoice)
							where: { saleId: current.id, entryType: { not: "REFUND" } },
							data: { transactionDate: businessDate },
						});
					await tx.salePayment.updateMany({
						where: { saleId: current.id },
						data: { paymentDate: businessDate },
					});
				}

				/* ── Track who edited this sale ── */
				const updatedByHistory = Array.isArray(current.updatedBy) ? current.updatedBy : [];
				const newUpdatedBy = [
					...updatedByHistory,
					{
						userId: req.user.id,
						userName: req.user.fullName || null,
						userEmail: req.user.email || null,
						updatedAt: new Date().toISOString(),
					},
				];
				const saleCustomerId = newPt === "PARTIAL"
					? (payload.paymentLegs.find(l => String(l.method).toUpperCase() === "CREDIT")?.customerId || null)
					: ((newPt === "CREDIT" || newPt === "BANK_TRANSFER" || newPt === "POS") ? (payload.customerId || null) : null);

				/* ── UPDATE SALE RECORD ── */
				await tx.sale.update({
					where: { id: current.id },
					data: {
						airlineId: payload.airlineId,
						vendorId: payload.vendorId,
						customerId: saleCustomerId,
						bankId: newPt === "BANK_TRANSFER" ? (payload.bankId || null) : null,
						posId: newPt === "POS" ? (payload.posId || null) : null,
						posCardType: newPt === "POS" ? (payload.posCardType || null) : null,
						posCommissionRate: newPt === "POS" ? (payload.posCommissionRate ?? null) : null,
						posOrderAmount: newPt === "POS" ? posAmt(payload.posOrderAmount) : null,
						posFee: newPt === "POS" ? posAmt(payload.posFee) : null,
						posFeeVat: newPt === "POS" ? posAmt(payload.posFeeVat) : null,
						accountId: newPt === "CASH" ? (await getCashAccount()).id : null,
						documentNo: payload.documentNo || null,
						pnr: payload.pnr ?? current.pnr,
						routeType: payload.routeType ?? current.routeType,
						tripType: payload.tripType ?? current.tripType,
						departureDate: payload.departureDate ? new Date(payload.departureDate) : current.departureDate,
						returnDate: payload.returnDate ? new Date(payload.returnDate) : current.returnDate,
						...resolveStay(payload, current),
						paxName: payload.paxName === undefined ? current.paxName : payload.paxName,
						destinations: payload.destinations ?? current.destinations,
						netPrice: newNet,
						sellPrice: newSell,
						profit: newSell - newNet ,
						vatAmount: Number(payload.vatAmount || 0),
						paxVat: Number(payload.paxVat || 0),
						miscCharges: Number(payload.miscCharges || 0),
						discount: payload.discount !== undefined ? Number(payload.discount || 0) : Number(current.discount || 0),
						...resolveVendorCharges(payload, newNet, current),
						paidAmount: newPaid,
						paymentType: newPt,
						paymentStatus: newPaid >= newSell ? "PAID" : newPaid > 0 ? "PARTIAL" : "DUE",
						remarks: payload.remarks || null,
						updatedBy: newUpdatedBy,
					},
				});

			}

			/* ══════════════════════════════════════════════════════
			   4.3  PERSIST ACCOUNT BALANCES
			══════════════════════════════════════════════════════ */
			for (const accId of touchedAccounts) {
				await tx.account.update({
					where: { id: accId },
					data: { balance: getBal(accId) },
				});
			}
			const totals = await tx.sale.aggregate({
				where: { invoiceId },
				_sum: { netPrice: true, sellPrice: true, profit: true },
			});

			await tx.salesInvoice.update({
				where: { id: invoiceId },
				data: {
					totalNet: totals._sum.netPrice || 0,
					totalSell: totals._sum.sellPrice || 0,
					totalProfit: totals._sum.profit || 0,
				},
			});

			return { invoiceId, deletedSalesCount: deletedSales.length, dateChanged };

		}, { timeout: 30000, maxWait: 10000 });

		return res.json({
			success: true,
			message: "Invoice updated successfully",
			data: result,
		});

	} catch (err) {
		console.error(err);
		return res.status(400).json({ success: false, error: err.message });
	}
});

/* ======================= DELETE INVOICE ======================= */
router.delete("/:invoiceId", authenticate, async (req, res) => {
	const { invoiceId } = req.params;

	try {
		await prisma.$transaction(async (tx) => {
			/* 1️⃣ Load invoice with sales + all payment-side relations */
			const invoice = await tx.salesInvoice.findUnique({
				where: { id: invoiceId },
				include: {
					sales: {
						include: {
							vendor: { include: { account: true } },
							customer: { include: { account: true } },
							bank: { include: { account: true } },
							pos: { include: { bank: { include: { account: true } } } },
							account: true, // cash account (populated when paymentType/leg = CASH)
							payments: {
								include: {
									bank: { include: { account: true } },
								pos: { include: { bank: { include: { account: true } } } },
								customer: { include: { account: true } },
								account: true, // cash account for PARTIAL cash legs
								},
							},
						},
					},
				},
			});

			if (!invoice) throw new Error("Invoice not found");
				if (invoice.sales.some((s) => s.status === "VOID"))
					throw new Error("Void sales are deleted from the Void tab");

			/* 2️⃣ Reverse each sale */
			for (const sale of invoice.sales) {
				const net = Number(sale.netPrice || 0);
				const sell = Number(sale.sellPrice || 0);
				const paid = Number(sale.paidAmount || 0);
				const pt = String(sale.paymentType || "").toUpperCase();

				/* ──────────────────────────────────────────────────
				   VENDOR REVERSAL
				────────────────────────────────────────────────── */
				if (sale.vendor?.account) {
					const vendor = sale.vendor;
					const accId = vendor.account.id;
					const isDebit = vendor.category === "DEBIT";

					const delta = isDebit ? -net : net; // Opposite of original

					await tx.ledgerEntry.deleteMany({
						where: {
							saleId: sale.id,
							accountId: accId,
							entryType: "SALE",
						},
					});

					await tx.account.update({
						where: { id: accId },
						data: { balance: { increment: delta } },
					});
				}

				/* ──────────────────────────────────────────────────
				   PAYMENT-SIDE REVERSAL
				────────────────────────────────────────────────── */
				if (pt === "CASH") {
					if (sale.account) {
						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: sale.account.id,
								entryType: "PAYMENT",
							},
						});

						await tx.account.update({
							where: { id: sale.account.id },
							data: { balance: { decrement: paid } },
						});
					}
				}

				else if (pt === "BANK_TRANSFER") {
					if (sale.bank?.account) {
						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: sale.bank.account.id,
								entryType: "PAYMENT",
							},
						});

						await tx.account.update({
							where: { id: sale.bank.account.id },
							data: { balance: { decrement: paid } },
						});
					}

					const remainingBT = sell - paid;
					if (remainingBT > 0 && sale.customer?.account) {
						const accId = sale.customer.account.id;

						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: accId,
								entryType: { in: ["SALE", "PAYMENT"] },
							},
						});

						await tx.account.update({
							where: { id: accId },
							data: { balance: { decrement: remainingBT } },
						});
					}
				}

				else if (pt === "POS") {
					if (sale.pos?.bank?.account) {
						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: sale.pos.bank.account.id,
								entryType: "PAYMENT",
							},
						});

						await tx.account.update({
							where: { id: sale.pos.bank.account.id },
							data: { balance: { decrement: paid } },
						});
					}

					const remainingPos = sell - paid;
					if (remainingPos > 0 && sale.customer?.account) {
						const accId = sale.customer.account.id;

						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: accId,
								entryType: { in: ["SALE", "PAYMENT"] },
							},
						});

						await tx.account.update({
							where: { id: accId },
							data: { balance: { decrement: remainingPos } },
						});
					}
				}

				else if (pt === "CREDIT") {
					if (sale.customer?.account) {
						const accId = sale.customer.account.id;

						await tx.ledgerEntry.deleteMany({
							where: {
								saleId: sale.id,
								accountId: accId,
								entryType: { in: ["SALE", "PAYMENT"] },
							},
						});

						const balanceDelta = -(sell - paid); // Remove receivable created at sale time
						await tx.account.update({
							where: { id: accId },
							data: { balance: { increment: balanceDelta } },
						});
					}
				}

				else if (pt === "PARTIAL") {
					for (const leg of sale.payments || []) {
						const lm = String(leg.method || "").toUpperCase();
						const legAmount = Number(leg.amount || 0);

						if (lm === "CASH" && leg.account) {
							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.account.id },
								data: { balance: { decrement: legAmount } },
							});
						}

						else if (lm === "BANK_TRANSFER" && leg.bank?.account) {
							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.bank.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.bank.account.id },
								data: { balance: { decrement: legAmount } },
							});
						}

						else if (lm === "POS" && leg.pos?.bank?.account) {
								await tx.ledgerEntry.deleteMany({
									where: {
										saleId: sale.id,
										accountId: leg.pos.bank.account.id,
										entryType: "PAYMENT",
									},
								});

								await tx.account.update({
									where: { id: leg.pos.bank.account.id },
									data: { balance: { decrement: legAmount } },
								});
							}

							else if (lm === "CREDIT" && leg.customer?.account) {
							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.customer.account.id,
									entryType: { in: ["SALE", "PAYMENT"] },
								},
							});

							await tx.account.update({
								where: { id: leg.customer.account.id },
								data: { balance: { decrement: legAmount } },
							});
						}
					}

					await tx.salePayment.deleteMany({ where: { saleId: sale.id } });
				}
			}

			/* 3️⃣ Safety cleanup — delete all remaining ledger entries for this invoice */
			await tx.ledgerEntry.deleteMany({
				where: { invoiceId },
			});

			/* 4️⃣ Delete sales */
			await tx.sale.deleteMany({
				where: { invoiceId },
			});

			/* 5️⃣ Delete invoice */
			await tx.salesInvoice.delete({
				where: { id: invoiceId },
			});
		}, { timeout: 30000 });

		res.json({
			success: true,
			message: "Invoice deleted successfully",
		});
	} catch (err) {
		console.error(err);
		res.status(400).json({
			success: false,
			error: err.message || "Failed to delete invoice",
		});
	}
});

router.delete("/sale/:saleId", authenticate, async (req, res) => {
	const { saleId } = req.params;

	try {
		await prisma.$transaction(async (tx) => {
			/* ── 1. Fetch sale with everything needed for reversal ── */
			const sale = await tx.sale.findUnique({
				where: { id: saleId },
				include: {
					invoice: { include: { sales: true } },
					vendor: { include: { account: true } },
					customer: { include: { account: true } },
					bank: { include: { account: true } },
					pos: { include: { bank: { include: { account: true } } } },
					account: true, // cash account
					payments: {
						include: {
							bank: { include: { account: true } },
								pos: { include: { bank: { include: { account: true } } } },
								customer: { include: { account: true } },
								account: true, // cash account for PARTIAL cash legs
						},
					},
				},
			});

			if (!sale) throw new Error("Sale record not found");
			if (sale.status === "VOID") throw new Error("Void sales are deleted from the Void tab");

			const net = Number(sale.netPrice || 0);
			const sell = Number(sale.sellPrice || 0);
			const paid = Number(sale.paidAmount || 0);
			const pt = String(sale.paymentType || "").toUpperCase();
			const invoiceId = sale.invoiceId;

			/* ══════════════════════════════════════════════════════
			   STEP 1 — REVERSE VENDOR SIDE
			   Undo vendor SALE ledger + restore account balance
			══════════════════════════════════════════════════════ */
			if (sale.vendor?.account) {
				const vendorAccId = sale.vendor.account.id;
				const isDebitVendor = sale.vendor.category === "DEBIT";

				await tx.ledgerEntry.deleteMany({
					where: {
						saleId: sale.id,
						accountId: vendorAccId,
						entryType: "SALE",
					},
				});

				await tx.account.update({
					where: { id: vendorAccId },
					data: {
						balance: {
							increment: isDebitVendor ? -net : net,
						},
					},
				});
			}
			if (pt === "CASH") {
				/* Cash received full paid amount in create/update API */
				if (sale.account) {
					await tx.ledgerEntry.deleteMany({
						where: {
							saleId: sale.id,
							accountId: sale.account.id,
							entryType: "PAYMENT",
						},
					});

					await tx.account.update({
						where: { id: sale.account.id },
						data: { balance: { decrement: paid } },
					});
				}
			}

			else if (pt === "BANK_TRANSFER") {
				/* Bank received paid amount in create API */
				if (!sale.bank?.account) {
					throw new Error("Related bank account not found for bank transfer sale");
				}

				await tx.ledgerEntry.deleteMany({
					where: {
						saleId: sale.id,
						accountId: sale.bank.account.id,
						entryType: "PAYMENT",
					},
				});

				await tx.account.update({
					where: { id: sale.bank.account.id },
					data: {
						balance: { decrement: paid },
					},
				});

				/* If there was a remaining balance charged to customer */
				const remainingBT = sell - paid;
				if (remainingBT > 0 && sale.customer?.account) {
					const accId = sale.customer.account.id;

					await tx.ledgerEntry.deleteMany({
						where: {
							saleId: sale.id,
							accountId: accId,
							entryType: { in: ["SALE", "PAYMENT"] },
						},
					});

					await tx.account.update({
						where: { id: accId },
						data: { balance: { decrement: remainingBT } },
					});
				}
			}

			else if (pt === "POS") {
				/* POS bank received paid amount in create API */
				if (!sale.pos?.bank?.account) {
					throw new Error("Related bank account not found for POS sale");
				}

				await tx.ledgerEntry.deleteMany({
					where: {
						saleId: sale.id,
						accountId: sale.pos.bank.account.id,
						entryType: "PAYMENT",
					},
				});

				await tx.account.update({
					where: { id: sale.pos.bank.account.id },
					data: {
						balance: { decrement: paid },
					},
				});

				/* If there was a remaining balance charged to customer */
				const remainingPos = sell - paid;
				if (remainingPos > 0 && sale.customer?.account) {
					const accId = sale.customer.account.id;

					await tx.ledgerEntry.deleteMany({
						where: {
							saleId: sale.id,
							accountId: accId,
							entryType: { in: ["SALE", "PAYMENT"] },
						},
					});

					await tx.account.update({
						where: { id: accId },
						data: { balance: { decrement: remainingPos } },
					});
				}
			}

			else if (pt === "CREDIT") {
				if (!sale.customer?.account) {
					throw new Error("Related customer account not found for credit sale");
				}

				const customerAccId = sale.customer.account.id;

				await tx.ledgerEntry.deleteMany({
					where: {
						saleId: sale.id,
						accountId: customerAccId,
						entryType: { in: ["SALE", "PAYMENT"] },
					},
				});

				await tx.account.update({
					where: { id: customerAccId },
					data: {
						balance: { decrement: sell - paid },
					},
				});
			}

			else if (pt === "PARTIAL") {
				const creditLeg = sale.payments.find(
					l => String(l.method || "").toUpperCase() === "CREDIT"
				);

				if (creditLeg) {
					if (!creditLeg.customer?.account) {
						throw new Error(`Related customer account not found for payment leg ${creditLeg.id}`);
					}

					const custAccId = creditLeg.customer.account.id;

					// Delete the consolidated SALE debit + PAYMENT credits
					// booked on the customer's ledger for this sale.
					await tx.ledgerEntry.deleteMany({
						where: {
							saleId: sale.id,
							accountId: custAccId,
							entryType: { in: ["SALE", "PAYMENT"] },
						},
					});

					let totalPaidNow = 0;

					for (const leg of sale.payments) {
						const legMethod = String(leg.method || "").toUpperCase();
						const legAmount = Number(leg.amount || 0);

						if (legMethod === "CASH") {
							if (!leg.account) {
								throw new Error(`Related cash account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.account.id },
								data: { balance: { decrement: legAmount } },
							});

							totalPaidNow += legAmount;
						} else if (legMethod === "BANK_TRANSFER") {
							if (!leg.bank?.account) {
								throw new Error(`Related bank account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.bank.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.bank.account.id },
								data: { balance: { decrement: legAmount } },
							});

							totalPaidNow += legAmount;
						} else if (legMethod === "POS") {
							if (!leg.pos?.bank?.account) {
								throw new Error(`Related POS bank account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.pos.bank.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.pos.bank.account.id },
								data: { balance: { decrement: legAmount } },
							});

							totalPaidNow += legAmount;
						}
					}
					await tx.account.update({
						where: { id: custAccId },
						data: { balance: { decrement: sell - totalPaidNow } },
					});

				} else {
					for (const leg of sale.payments) {
						const legMethod = String(leg.method || "").toUpperCase();
						const legAmount = Number(leg.amount || 0);

						if (legMethod === "CASH") {
							if (!leg.account) {
								throw new Error(`Related cash account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.account.id },
								data: { balance: { decrement: legAmount } },
							});
						} else if (legMethod === "BANK_TRANSFER") {
							if (!leg.bank?.account) {
								throw new Error(`Related bank account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.bank.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.bank.account.id },
								data: { balance: { decrement: legAmount } },
							});
						} else if (legMethod === "POS") {
							if (!leg.pos?.bank?.account) {
								throw new Error(`Related POS bank account not found for payment leg ${leg.id}`);
							}

							await tx.ledgerEntry.deleteMany({
								where: {
									saleId: sale.id,
									accountId: leg.pos.bank.account.id,
									entryType: "PAYMENT",
								},
							});

							await tx.account.update({
								where: { id: leg.pos.bank.account.id },
								data: { balance: { decrement: legAmount } },
							});
						}
					}
				}

				/* Delete payment legs after reversal */
				await tx.salePayment.deleteMany({
					where: { saleId: sale.id },
				});
			}

			await tx.ledgerEntry.deleteMany({
				where: { saleId: sale.id },
			});

			/* ══════════════════════════════════════════════════════
			   STEP 4 — DELETE SALE
			══════════════════════════════════════════════════════ */
			await tx.sale.delete({
				where: { id: sale.id },
			});
			const remainingSales = sale.invoice.sales.filter((s) => s.id !== sale.id);

			if (remainingSales.length === 0) {
				await tx.salesInvoice.delete({
					where: { id: invoiceId },
				});
			} else {
				const newTotalNet = remainingSales.reduce(
					(sum, s) => sum + Number(s.netPrice || 0),
					0
				);
				const newTotalSell = remainingSales.reduce(
					(sum, s) => sum + Number(s.sellPrice || 0),
					0
				);
				const newTotalProfit = remainingSales.reduce(
					(sum, s) => sum + Number(s.profit || 0),
					0
				);

				await tx.salesInvoice.update({
					where: { id: invoiceId },
					data: {
						totalNet: newTotalNet,
						totalSell: newTotalSell,
						totalProfit: newTotalProfit,
					},
				});
			}
		}, { timeout: 30000 });

		return res.json({
			success: true,
			message: "Sale deleted and related balances reversed successfully",
		});
	} catch (err) {
		console.error(err);
		return res.status(400).json({
			success: false,
			error: err.message,
		});
	}
});
// PATCH /api/sales/:invoiceId/branch — admin only: move an invoice, with all its sales, to another branch
router.patch("/:invoiceId/branch", authenticate, async (req, res) => {
	try {
		if (!isAdminUser(req)) {
			return res.status(403).json({ success: false, error: "Only an admin can move a sale to another branch" });
		}
		const { branchId } = req.body || {};
		if (!branchId) return res.status(400).json({ success: false, error: "branchId is required" });

		const target = await prisma.branch.findUnique({
			where: { id: String(branchId) },
			select: { id: true, name: true, code: true },
		});
		if (!target) return res.status(404).json({ success: false, error: "Branch not found" });

		const invoice = await prisma.salesInvoice.findUnique({
			where: { id: req.params.invoiceId },
			include: {
				branch: { select: { id: true, name: true, code: true } },
				sales: { select: { id: true, updatedBy: true } },
			},
		});
		if (!invoice) return res.status(404).json({ success: false, error: "Invoice not found" });

		const result = { invoiceId: invoice.id, branchId: target.id, branchName: target.name, branchCode: target.code };
		if (invoice.branchId === target.id) {
			return res.json({ success: true, message: "The sale is already in this branch", data: result });
		}

		const note = `Moved to branch ${target.name} (${target.code})${invoice.branch ? ` from ${invoice.branch.name}` : ""}`;
		await prisma.$transaction(async (tx) => {
			await tx.salesInvoice.update({ where: { id: invoice.id }, data: { branchId: target.id } });
			// shows in each sale's history, like any other edit
			for (const s of invoice.sales) {
				await tx.sale.update({
					where: { id: s.id },
					data: {
						updatedBy: [
							...(Array.isArray(s.updatedBy) ? s.updatedBy : []),
							{
								userId: req.user.id,
								userName: req.user.fullName || null,
								userEmail: req.user.email || null,
								updatedAt: new Date().toISOString(),
								note,
							},
						],
					},
				});
			}
		});

		res.json({ success: true, message: note, data: result });
	} catch (err) {
		console.error(err);
		res.status(400).json({ success: false, error: err.message || "Failed to move the sale" });
	}
});

// PATCH /api/sales/:invoiceId/agent — admin only: put another user (agent) on an invoice, with all its sales
router.patch("/:invoiceId/agent", authenticate, async (req, res) => {
	try {
		if (!isAdminUser(req)) {
			return res.status(403).json({ success: false, error: "Only an admin can change a sale's agent" });
		}
		const { agentId } = req.body || {};
		if (!agentId) return res.status(400).json({ success: false, error: "agentId is required" });

		const target = await prisma.user.findUnique({
			where: { id: String(agentId) },
			select: { id: true, fullName: true, email: true, isActive: true },
		});
		if (!target) return res.status(404).json({ success: false, error: "Agent not found" });
		if (!target.isActive) return res.status(400).json({ success: false, error: "This agent is not active" });

		const invoice = await prisma.salesInvoice.findUnique({
			where: { id: req.params.invoiceId },
			include: {
				user: { select: { id: true, fullName: true, email: true } },
				sales: { select: { id: true, updatedBy: true } },
			},
		});
		if (!invoice) return res.status(404).json({ success: false, error: "Invoice not found" });

		const result = { invoiceId: invoice.id, agentId: target.id, agentName: target.fullName, agentEmail: target.email };
		if (invoice.userId === target.id) {
			return res.json({ success: true, message: "The sale already belongs to this agent", data: result });
		}

		const note = `Agent changed to ${target.fullName}${invoice.user ? ` from ${invoice.user.fullName}` : ""}`;
		await prisma.$transaction(async (tx) => {
			await tx.salesInvoice.update({ where: { id: invoice.id }, data: { userId: target.id } });
			// shows in each sale's history, like any other edit
			for (const s of invoice.sales) {
				await tx.sale.update({
					where: { id: s.id },
					data: {
						updatedBy: [
							...(Array.isArray(s.updatedBy) ? s.updatedBy : []),
							{
								userId: req.user.id,
								userName: req.user.fullName || null,
								userEmail: req.user.email || null,
								updatedAt: new Date().toISOString(),
								note,
							},
						],
					},
				});
			}
		}, { timeout: 30000, maxWait: 10000 });

		res.json({ success: true, message: note, data: result });
	} catch (err) {
		console.error(err);
		res.status(400).json({ success: false, error: err.message || "Failed to change the agent" });
	}
});

// Void sales (status VOID) have their own edit + delete; create is POST / above
router.put("/void/:saleId", authenticate, voidSales.update);
router.delete("/void/:saleId", authenticate, voidSales.remove);

export default router;
