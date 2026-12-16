// Which branch a payment is recorded for.
//
// A payment belongs to the branch of the person who receives it. A user whose role has the
// PAYMENT_ALL_BRANCHES permission (the Sub Agent, who takes payments for every branch) — and an admin — may
// record or move a payment to ANY active branch; everyone else is always on their own branch.

export const ALL_BRANCHES_PERMISSION = "PAYMENT_ALL_BRANCHES";

export async function canUseAnyBranch(db, userId) {
  if (!userId) return false;
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { role: { select: { name: true, permissionLinks: { select: { permission: { select: { name: true } } } } } } },
  });
  if (!user?.role) return false;
  if (String(user.role.name).toUpperCase() === "ADMIN") return true;
  return user.role.permissionLinks.some((l) => l.permission?.name === ALL_BRANCHES_PERMISSION);
}

/**
 * -> { branchId, branchCode } to record the payment under.
 * `requested` empty (or the user's own branch) -> the user's own branch from the token.
 * Another branch -> only with the permission, and the branch must exist and be active.
 * Throws an Error with .status (403 / 400) otherwise.
 */
export async function resolvePaymentBranch(db, reqUser, requested) {
  const own = { branchId: reqUser.branchId || null, branchCode: reqUser.branchCode || null };
  const wanted = requested ? String(requested) : "";
  if (!wanted || wanted === own.branchId) return own;

  if (!(await canUseAnyBranch(db, reqUser.id))) {
    const e = new Error("You can only record payments for your own branch");
    e.status = 403;
    throw e;
  }
  const branch = await db.branch.findUnique({ where: { id: wanted }, select: { id: true, code: true, isActive: true } });
  if (!branch) {
    const e = new Error("Branch not found");
    e.status = 400;
    throw e;
  }
  if (!branch.isActive) {
    const e = new Error("That branch is inactive");
    e.status = 400;
    throw e;
  }
  return { branchId: branch.id, branchCode: branch.code };
}
