// Detects whether a refund (and its negative mirror sale) still matches the ORIGINAL sale it was made from.
//
// An admin may change a sale after it was refunded. The refund, its two ledger entries and the negative sale
// then no longer match until "Sync now" is pressed on the refund. Nothing is stored for this: the answer is
// worked out by comparing the original sale with the mirror sale and the refund, so it can never drift or
// be forgotten, and it clears itself the moment the two agree again.

const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
const text = (v) => (v === null || v === undefined ? "" : String(v).trim());
const day = (v) => (v ? new Date(v).getTime() : 0);

// the CREDIT customer of a sale (a CREDIT sale's own customer, or a PARTIAL sale's credit leg)
export const creditCustomerOf = (sale) => {
  const pt = String(sale?.paymentType || "").toUpperCase();
  if (pt === "CREDIT") return sale.customer || null;
  if (pt === "PARTIAL") {
    const leg = (sale.payments || []).find((l) => String(l.method).toUpperCase() === "CREDIT");
    return leg?.customer || null;
  }
  return null;
};

// what the negative mirror sale should hold for the given original sale (same shape POST /api/refunds writes)
export function mirrorFieldsFor(original, refundReason) {
  const credit = creditCustomerOf(original);
  const neg = (v) => -(Number(v || 0));
  return {
    airlineId: original.airlineId,
    vendorId: original.vendorId,
    customerId: original.customerId || credit?.id || null,
    documentNo: `REF-${original.documentNo || original.id}`,
    pnr: original.pnr || null,
    paxName: original.paxName || null,
    routeType: original.routeType || null,
    tripType: original.tripType || null,
    departureDate: original.departureDate || null,
    returnDate: original.returnDate || null,
    saleType: original.saleType || null,
    checkInDate: original.checkInDate || null,
    checkOutDate: original.checkOutDate || null,
    hotelName: original.hotelName || null,
    destinations: original.destinations || null,
    netPrice: neg(original.netPrice),
    sellPrice: neg(original.sellPrice),
    profit: neg(original.profit),
    vatAmount: neg(original.vatAmount),
    paxVat: neg(original.paxVat),
    miscCharges: neg(original.miscCharges),
    paymentType: original.paymentType,
    remarks: `REFUND | Original Doc: ${original.documentNo || original.id} | Reason: ${refundReason || "-"}`,
  };
}

const MONEY_FIELDS = [
  ["netPrice", "Net price"],
  ["sellPrice", "Sell price"],
  ["profit", "Profit"],
  ["vatAmount", "VAT"],
  ["paxVat", "Passenger VAT"],
  ["miscCharges", "Misc charges"],
];
const TEXT_FIELDS = [
  ["documentNo", "Document no"],
  ["pnr", "PNR"],
  ["paxName", "Passenger name"],
  ["routeType", "Route type"],
  ["tripType", "Trip type"],
  ["saleType", "Sale type"],
  ["hotelName", "Hotel"],
  ["paymentType", "Payment type"],
];
const DATE_FIELDS = [
  ["departureDate", "Departure date"],
  ["returnDate", "Return date"],
  ["checkInDate", "Check-in date"],
  ["checkOutDate", "Check-out date"],
];

/**
 * @param original  the refunded sale, with payments{customer{account}} and customer{account}
 * @param refund    the Refund record
 * @param mirror    the negative sale (refundRecordId = refund.id), or null if missing
 * @param names     optional { vendor: {id: name}, airline: {id: name}, customer: {id: name} } to show names, not ids
 * @returns         [{ field, label, from, to }] — empty when everything agrees
 */
export function refundSyncChanges(original, refund, mirror, names = {}) {
  const changes = [];
  const add = (field, label, from, to) => changes.push({ field, label, from, to });
  if (!original || !refund) return changes;

  const feeOf = num(refund.refundFee);
  const chargesOf = num(refund.cancellationCharges);
  const expected = mirrorFieldsFor(original, refund.refundReason);

  if (mirror) {
    for (const [f, label] of MONEY_FIELDS) {
      // the mirror holds the negative of the original, so show both as plain amounts
      if (num(mirror[f]) !== num(expected[f])) add(f, label, num(-(Number(mirror[f]) || 0)), num(original[f]));
    }
    for (const [f, label] of TEXT_FIELDS) {
      if (text(mirror[f]) !== text(expected[f])) {
        add(f, label, f === "documentNo" ? text(mirror[f]).replace(/^REF-/, "") : text(mirror[f]), f === "documentNo" ? text(original.documentNo) : text(expected[f]));
      }
    }
    for (const [f, label] of DATE_FIELDS) {
      if (day(mirror[f]) !== day(expected[f])) add(f, label, mirror[f] || null, expected[f] || null);
    }
    if (JSON.stringify(mirror.destinations ?? null) !== JSON.stringify(expected.destinations ?? null)) {
      add("destinations", "Destinations", mirror.destinations ?? null, expected.destinations ?? null);
    }
    if ((mirror.vendorId || null) !== (expected.vendorId || null)) {
      add("vendorId", "Vendor", names.vendor?.[mirror.vendorId] || mirror.vendorId, names.vendor?.[expected.vendorId] || expected.vendorId);
    }
    if ((mirror.airlineId || null) !== (expected.airlineId || null)) {
      add("airlineId", "Airline", names.airline?.[mirror.airlineId] || mirror.airlineId, names.airline?.[expected.airlineId] || expected.airlineId);
    }
    if ((mirror.customerId || null) !== (expected.customerId || null)) {
      add("customerId", "Customer", names.customer?.[mirror.customerId] || mirror.customerId || "—", names.customer?.[expected.customerId] || expected.customerId || "—");
    }
  }

  // the refund's own amounts follow the original's prices: vendor refund = net - fee, customer = net - fee - charges
  const wantVendor = num(Number(original.netPrice) - feeOf);
  const wantCustomer = num(Number(original.netPrice) - feeOf - chargesOf);
  if (num(refund.vendorRefundAmount) !== wantVendor) add("vendorRefundAmount", "Vendor refund", num(refund.vendorRefundAmount), wantVendor);
  if (num(refund.netRefundToCustomer) !== wantCustomer) add("netRefundToCustomer", "Refund to customer", num(refund.netRefundToCustomer), wantCustomer);

  // a refund credited to the customer's own account must follow that customer
  if (refund.refundType === "CUSTOMER_LEDGER" && refund.status !== "DUE" && refund.payoutAccountId) {
    const credit = creditCustomerOf(original);
    const wantAccount = credit?.account?.id || null;
    if (wantAccount !== refund.payoutAccountId) {
      add("payoutAccount", "Refund credited to customer", names.payoutCustomer || "previous customer", credit?.customerName || "— (no credit customer)");
    }
  }

  return changes;
}

const ORIGINAL_INCLUDE = {
  customer: { include: { account: true } },
  payments: { include: { customer: { include: { account: true } } } },
};

/**
 * Sync state for many refunds at once (2 + 1 queries): Map(refundId -> changes[]).
 * `db` is the PrismaClient or a transaction client.
 */
export async function loadRefundSyncState(db, refundIds) {
  const ids = [...new Set((refundIds || []).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;

  const refunds = await db.refund.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, saleId: true, status: true, refundType: true, payoutAccountId: true, refundFee: true,
      cancellationCharges: true, vendorRefundAmount: true, netRefundToCustomer: true, refundReason: true,
      sale: { include: ORIGINAL_INCLUDE },
    },
  });
  const mirrors = await db.sale.findMany({ where: { refundRecordId: { in: ids } } });
  const mirrorByRefund = new Map(mirrors.map((m) => [m.refundRecordId, m]));

  // names for the vendor / airline / customer changes
  const vendorIds = new Set(), airlineIds = new Set(), customerIds = new Set();
  for (const r of refunds) {
    const m = mirrorByRefund.get(r.id);
    for (const s of [r.sale, m]) {
      if (!s) continue;
      if (s.vendorId) vendorIds.add(s.vendorId);
      if (s.airlineId) airlineIds.add(s.airlineId);
      if (s.customerId) customerIds.add(s.customerId);
    }
    const credit = creditCustomerOf(r.sale);
    if (credit?.id) customerIds.add(credit.id);
  }
  const [vendors, airlines, customers] = await Promise.all([
    vendorIds.size ? db.vendor.findMany({ where: { id: { in: [...vendorIds] } }, select: { id: true, vendorName: true } }) : [],
    airlineIds.size ? db.airlineCode.findMany({ where: { id: { in: [...airlineIds] } }, select: { id: true, airlineName: true, airlineCode: true } }) : [],
    customerIds.size ? db.customer.findMany({ where: { id: { in: [...customerIds] } }, select: { id: true, customerName: true } }) : [],
  ]);
  const names = {
    vendor: Object.fromEntries(vendors.map((v) => [v.id, v.vendorName])),
    airline: Object.fromEntries(airlines.map((a) => [a.id, a.airlineCode ? `${a.airlineCode} - ${a.airlineName}` : a.airlineName])),
    customer: Object.fromEntries(customers.map((c) => [c.id, c.customerName])),
  };

  for (const r of refunds) {
    out.set(r.id, refundSyncChanges(r.sale, r, mirrorByRefund.get(r.id) || null, names));
  }
  return out;
}
