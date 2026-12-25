// Shared Bimyah!+ entitlement currency rule (audit M7/M36).
//
// A subscription row only counts as B+ while it is active AND inside its
// paid period. Lifetime rows never expire, and a null current_period_end
// means no expiry was recorded (admin comps, lifetime grants), so those
// keep counting: the failure mode we must not create is revoking real
// members whose rows were stamped by column defaults (environment
// defaults to 'sandbox' on legit rows, which is why environment is NOT
// part of this check; sandbox grants are stopped at checkout/webhook
// time instead, where the environment is pinned server-side).
export type EntitlementRow = {
  plan?: string | null;
  status?: string | null;
  current_period_end?: string | null;
};

export function isEntitlementCurrent(
  row: EntitlementRow | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!row || row.status !== "active") return false;
  if (!row.current_period_end) return true; // lifetime/comp with no recorded end
  // Lifetime rows WITH a period end (Discord grants) expire at that end.
  const end = Date.parse(row.current_period_end);
  return Number.isNaN(end) || end > now;
}

/** Pick the row that currently grants B+, preferring lifetime. */
export function currentEntitlement<T extends EntitlementRow>(
  rows: readonly T[] | null | undefined,
  now: number = Date.now(),
): T | null {
  const current = (rows ?? []).filter((r) => isEntitlementCurrent(r, now));
  return current.find((r) => r.plan === "lifetime") ?? current[0] ?? null;
}
