// Account balance checks.
//
// Every account keeps a stored `balance` that the app moves with each posting, next to its ledger entries. The two
// must always move together. The ledger figure of an account is its debit/credit total, with the sign of its type:
//   CUSTOMER and EXPENSE accounts:  debit - credit
//   BANK, CASH and VENDOR accounts: credit - debit
// "Drift" = stored balance - ledger figure. It should be 0.

const EPS = 0.01;
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const ledgerSign = (type) => (type === "CUSTOMER" || type === "EXPENSE" ? 1 : -1);

export class BalanceMismatchError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = "BalanceMismatchError";
    this.code = "BALANCE_MISMATCH";
    this.details = details;
  }
}

/** { id, name, type, stored, ledger, drift } of one account, read through `db` (the client or a transaction). */
export async function accountDrift(db, accountId) {
  const acc = await db.account.findUnique({ where: { id: accountId }, select: { id: true, name: true, type: true, balance: true } });
  if (!acc) throw new Error(`Account ${accountId} not found`);
  const agg = await db.ledgerEntry.aggregate({ where: { accountId }, _sum: { debit: true, credit: true } });
  const ledger = ledgerSign(acc.type) * ((agg._sum.debit || 0) - (agg._sum.credit || 0));
  const stored = Number(acc.balance || 0);
  return { id: acc.id, name: acc.name, type: acc.type, stored: r2(stored), ledger: r2(ledger), drift: r2(stored - ledger) };
}

/**
 * Use inside a transaction, before posting anything:
 *   const guard = await balanceGuard(tx, [partyAccountId, bankAccountId, cashAccountId]);
 *   ... post the ledger entries and move the balances ...
 *   await guard.verify();   // throws BalanceMismatchError -> the whole transaction rolls back
 *
 * verify() requires that, for every account it touched, the stored balance moved by exactly as much as the ledger
 * did. An account that already had drift before is not blocked by it: only a posting that makes the drift bigger is
 * refused (one that leaves it or shrinks it — e.g. deleting a payment that was posted wrongly — goes through).
 */
// drift of several accounts with two queries (the accounts + one grouped sum of their ledger entries)
async function driftMany(db, ids) {
  const accounts = await db.account.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, type: true, balance: true } });
  const groups = await db.ledgerEntry.groupBy({ by: ["accountId"], where: { accountId: { in: ids } }, orderBy: { accountId: "asc" }, _sum: { debit: true, credit: true } });
  const sums = new Map(groups.map((g) => [g.accountId, g._sum]));
  const out = new Map();
  for (const acc of accounts) {
    const s = sums.get(acc.id) || {};
    const ledger = ledgerSign(acc.type) * ((s.debit || 0) - (s.credit || 0));
    const stored = Number(acc.balance || 0);
    out.set(acc.id, { id: acc.id, name: acc.name, type: acc.type, stored: r2(stored), ledger: r2(ledger), drift: r2(stored - ledger) });
  }
  return out;
}

export async function balanceGuard(tx, accountIds) {
  const ids = [...new Set((accountIds || []).filter(Boolean).map(String))];
  const before = ids.length ? await driftMany(tx, ids) : new Map();

  return {
    async verify() {
      const bad = [];
      const after = ids.length ? await driftMany(tx, ids) : new Map();
      for (const id of ids) {
        const b = before.get(id);
        const a = after.get(id);
        if (!b || !a) continue;
        // refused only when the drift gets worse; reversing / correcting a posting that was already off is allowed
        if (Math.abs(a.drift) > Math.abs(b.drift) + EPS) {
          bad.push({
            account: a.name,
            type: a.type,
            storedChange: r2(a.stored - b.stored),
            ledgerChange: r2(a.ledger - b.ledger),
          });
        }
      }
      if (bad.length) {
        throw new BalanceMismatchError(
          `Balance check failed — ${bad
            .map((x) => `${x.account} (balance moved ${x.storedChange}, ledger moved ${x.ledgerChange})`)
            .join("; ")}. Nothing was saved.`,
          bad,
        );
      }
    },
  };
}

/** Every account whose stored balance differs from its ledger: [{ id, name, type, stored, ledger, drift }]. */
export async function findDriftingAccounts(db) {
  const accounts = await db.account.findMany({ select: { id: true } });
  const out = [];
  for (const { id } of accounts) {
    const d = await accountDrift(db, id);
    if (Math.abs(d.drift) > EPS) out.push(d);
  }
  return out;
}
