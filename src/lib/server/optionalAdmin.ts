import { supabaseAdmin } from "@/integrations/supabase/client.server";

/* For public list endpoints that admins also use to manage hidden
   rows: returns true only when the request carries a valid session
   for an admin. Everyone else (including signed-in non-admins) gets
   the public, hidden-filtered view (audit L89). */
export async function callerIsAdmin(): Promise<boolean> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const { createClient } = await import("@supabase/supabase-js");
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) return false;
    const authHeader = getRequest()?.headers?.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) return false;
    const token = authHeader.slice("Bearer ".length);
    if (!token) return false;
    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await supabase.auth.getClaims(token);
    const userId = data?.claims?.sub;
    if (error || !userId) return false;
    const { data: role } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    return !!role;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Shared admin/account lifecycle helpers (audit 2026-12-25).          */
/* Kept in this owned server-only module so admin.functions.ts and     */
/* account.functions.ts share one implementation instead of drifting   */
/* copies (the drift is what produced several of these findings).      */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const adminDb = supabaseAdmin as any;

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === "PGRST205" ||
    error.code === "42P01" ||
    /admin_grant_attribution/.test(error.message ?? "")
  );
}

/** Record who granted/created an admin in the server-only
 * admin_grant_attribution table. Auth user_metadata is user-editable,
 * so it cannot be the attribution of record (audit #7); it stays as a
 * legacy fallback read by the sweep until the migration lands, at
 * which point a missing table is the only tolerated failure. */
export async function recordAdminAttribution(
  userId: string,
  patch: { granted_by?: string | null; created_by?: string | null },
): Promise<void> {
  const { error } = await adminDb
    .from("admin_grant_attribution")
    .upsert(
      { user_id: userId, ...patch, updated_at: new Date().toISOString() },
      { onConflict: "user_id" },
    );
  if (error && !isMissingTableError(error)) {
    throw new Error(`Could not record admin attribution: ${error.message}`);
  }
}

/** Revoke every admin grant derived from granterId, transitively
 * (audit #2): an alt promoted by a derived alt is derived too.
 * Pages through ALL auth users (audit #26/#28, no fixed cap), reads
 * attribution from the server-only table plus legacy user_metadata,
 * and throws on any delete failure so the caller can retry while
 * the granter row still exists (audit #27). */
export async function revokeDerivedAdmins(granterId: string): Promise<number> {
  const grantersByUser = new Map<string, Set<string>>();
  const note = (userId: string, granter: unknown) => {
    if (typeof granter !== "string" || !granter || granter === userId) return;
    const set = grantersByUser.get(userId) ?? new Set<string>();
    set.add(granter);
    grantersByUser.set(userId, set);
  };

  for (let page = 1; ; page++) {
    const { data: usersRes, error } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage: 1000,
    });
    if (error) throw new Error(`Derived-admin sweep failed: ${error.message}`);
    const users = usersRes?.users ?? [];
    for (const u of users) {
      const meta = (u.user_metadata ?? {}) as Record<string, unknown>;
      note(u.id, meta.admin_granted_by);
      note(u.id, meta.admin_created_by);
    }
    if (users.length < 1000) break;
  }

  for (let offset = 0; ; offset += 1000) {
    const { data: rows, error } = await adminDb
      .from("admin_grant_attribution")
      .select("user_id, granted_by, created_by")
      .range(offset, offset + 999);
    if (error) {
      if (isMissingTableError(error)) break;
      throw new Error(`Derived-admin sweep failed: ${error.message}`);
    }
    for (const row of rows ?? []) {
      note(row.user_id, row.granted_by);
      note(row.user_id, row.created_by);
    }
    if (!rows || rows.length < 1000) break;
  }

  // Transitive closure: everyone whose granter is the removed admin
  // or anyone already in the derived set.
  const derived = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [userId, granters] of grantersByUser) {
      if (userId === granterId || derived.has(userId)) continue;
      for (const g of granters) {
        if (g === granterId || derived.has(g)) {
          derived.add(userId);
          grew = true;
          break;
        }
      }
    }
  }

  let revoked = 0;
  for (const userId of derived) {
    const { data: removed, error } = await supabaseAdmin
      .from("user_roles")
      .delete()
      .eq("user_id", userId)
      .eq("role", "admin")
      .select("user_id");
    if (error) {
      throw new Error(`Derived-admin sweep failed: ${error.message}`);
    }
    if (removed && removed.length > 0) revoked++;
  }
  return revoked;
}

const SLOT_SOURCES = new Set(["stripe", "paypal"]);

/** Cancel the user's active slot-source lifetime rows and release
 * each founding slot exactly once (audit #89). The conditional
 * status flip is the gate: only the call that wins active ->
 * cancelled releases, so retries and races cannot double-release.
 * Account deletion calls this before deleting subscription rows;
 * the cancelled row is then removed by the normal cleanup. */
export async function releaseLifetimeSlotsForUser(userId: string): Promise<void> {
  const { data: rows, error } = await adminDb
    .from("subscriptions")
    .select("id, plan, status, source")
    .eq("user_id", userId)
    .eq("plan", "lifetime")
    .eq("status", "active");
  if (error) throw new Error(`Could not check lifetime subscriptions: ${error.message}`);
  for (const row of rows ?? []) {
    if (!SLOT_SOURCES.has(row.source)) continue;
    const { data: flipped, error: flipErr } = await adminDb
      .from("subscriptions")
      .update({
        status: "cancelled",
        cancelled_at: new Date().toISOString(),
        cancel_at_period_end: false,
        revoked_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", "active")
      .select("id");
    if (flipErr) throw new Error(`Could not cancel lifetime subscription: ${flipErr.message}`);
    if (flipped && flipped.length > 0) {
      const { error: relErr } = await supabaseAdmin.rpc("release_lifetime_slot");
      if (relErr) throw new Error(`Could not release lifetime slot: ${relErr.message}`);
    }
  }
}

export function isSlotSource(source: string | null | undefined): boolean {
  return !!source && SLOT_SOURCES.has(source);
}

/** Abort account deletion while a live recurring subscription id
 * exists, so a deleted account is never charged again (audit #94;
 * shared by self-service and admin deletion). */
export async function guardNoRecurringBilling(userId: string): Promise<void> {
  const { data: rows, error } = await adminDb
    .from("subscriptions")
    .select("stripe_subscription_id, paypal_subscription_id, status")
    .eq("user_id", userId);
  if (error) {
    throw new Error(`Could not check subscriptions: ${error.message}`);
  }
  const recurring = (
    (rows ?? []) as Array<{
      stripe_subscription_id: string | null;
      paypal_subscription_id: string | null;
      status: string;
    }>
  ).some(
    (r) =>
      ["active", "past_due", "trialing", "unpaid"].includes(r.status) &&
      (r.stripe_subscription_id !== null || r.paypal_subscription_id !== null),
  );
  if (recurring) {
    throw new Error(
      "This account has a recurring Bimyah!+ subscription. Email info@playbimyah.com so we can cancel the billing first, then delete the account.",
    );
  }
}

/** Strip personal fields from the financial rows account deletion
 * must RETAIN (audit #24/#25): payments, gifts and bimbuck transfers
 * are the only record a later refund or chargeback can revoke a
 * recipient's grant from, and recruit_activations is the
 * once-per-recruit payout tombstone. Deleting them let a purchaser
 * recover the price while an alt kept the grant, and let one recruit
 * pay out repeatedly. The deleted account's uuid stays as a
 * pseudonymous key (the webhook matches transfers by it); emails,
 * notes and raw session payloads go. */
export async function anonymizeRetainedAccountRows(userId: string): Promise<void> {
  const { data: payments, error: payErr } = await adminDb
    .from("payments")
    .select("id, raw")
    .eq("user_id", userId);
  if (payErr) throw new Error(`Could not retain payment records: ${payErr.message}`);
  for (const payment of payments ?? []) {
    const raw = { ...((payment.raw ?? {}) as Record<string, unknown>) };
    // Keep only what refund/dispute revocation reads.
    const keep = [
      "kind", "priceId", "amount", "tombstone", "slot_claimed", "slot_released",
      "clawback", "clawback_state", "clawback_done", "restore_state", "restore_done",
      "revoked_by_dispute", "refunded_after_dispute",
    ];
    const stripped: Record<string, unknown> = {};
    for (const k of keep) if (k in raw) stripped[k] = raw[k];
    stripped.account_deleted = true;
    const { error } = await adminDb
      .from("payments")
      .update({ raw: stripped })
      .eq("id", payment.id);
    if (error) throw new Error(`Could not retain payment records: ${error.message}`);
  }
  const updates: Array<[string, Record<string, unknown>, string]> = [
    ["bplus_gifts", { recipient_email: null }, "purchaser_id"],
    ["bplus_gifts", { allocated_by: null }, "allocated_by"],
    ["bimbuck_transfers", { note: null }, "sender_id"],
    ["bimbuck_transfers", { note: null }, "recipient_id"],
  ];
  for (const [table, patch, column] of updates) {
    const { error } = await adminDb.from(table).update(patch).eq(column, userId);
    if (error) throw new Error(`Could not retain ${table} records: ${error.message}`);
  }
  // Null the sponsor on the activation tombstone once the migration
  // allows it; before that the row (and its pseudonymous referrer
  // uuid) is retained as-is. Either way it is never deleted.
  await adminDb
    .from("recruit_activations")
    .update({ referrer_id: null })
    .eq("referrer_id", userId);
}

function bulletinMediaPaths(...texts: Array<string | null | undefined>): string[] {
  const paths = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(/\/bulletin-media\/([^"'()\s]+)/g)) {
      try {
        paths.add(decodeURIComponent(m[1]));
      } catch {
        paths.add(m[1]);
      }
    }
  }
  return [...paths];
}

/** Remove bulletin-media objects referenced by bulletins the account
 * authored, plus anything left in their bulletin-media folder, so
 * deleting the author does not leave targeted media publicly
 * reachable (audit #91). Call before deleting the bulletin rows. */
export async function removeAuthorBulletinMedia(userId: string): Promise<void> {
  const { data: rows, error } = await adminDb
    .from("bulletins")
    .select("media_url, content_html")
    .eq("author_id", userId);
  if (error) throw new Error(`Could not list authored bulletins: ${error.message}`);
  const paths = new Set<string>();
  for (const row of rows ?? []) {
    for (const p of bulletinMediaPaths(row.media_url, row.content_html)) paths.add(p);
  }
  for (let offset = 0; ; offset += 100) {
    const { data: entries, error: listError } = await supabaseAdmin.storage
      .from("bulletin-media")
      .list(userId, { limit: 100, offset });
    if (listError) throw new Error(`Could not list bulletin media: ${listError.message}`);
    for (const e of entries ?? []) {
      if (e.id) paths.add(`${userId}/${e.name}`);
    }
    if (!entries || entries.length < 100) break;
  }
  if (paths.size === 0) return;
  const { error: removeError } = await supabaseAdmin.storage
    .from("bulletin-media")
    .remove([...paths]);
  if (removeError) {
    throw new Error(`Could not remove bulletin media: ${removeError.message}`);
  }
}
