import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Permanently delete the signed-in user's account and every record tied to
 * it. The production schema has no foreign keys (and no ON DELETE CASCADE)
 * pointing at auth.users or profiles, so each table is cleaned explicitly.
 *
 * Order matters:
 *  1. Guard: Bimyah!+ is sold as one-time lifetime purchases, so there is
 *     normally nothing recurring to cancel. If a subscription row ever
 *     carries a live Stripe/PayPal subscription id, deletion aborts so the
 *     recurring billing can be cancelled first instead of charging a
 *     deleted account.
 *  2. Remove the user's uploaded files (avatar + card backs).
 *  3. Delete rows from every table keyed by the user's id or email.
 *  4. Delete the auth user itself.
 *
 * Ephemeral match state is out of scope by design: discord_games and the
 * `state` JSON of in-progress games are transient session blobs, not
 * account records, and expire with the match.
 */

// The generated Database types predate a few tables (discord_*), so the
// cleanup runs through an untyped handle on the service-role client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabaseAdmin as any;

/** Tables with a plain user_id column holding the account's own rows. */
const TABLES_BY_USER_ID = [
  "bulletin_hides",
  "bulletin_reads",
  "card_backs",
  "challenge_match_reports",
  "founding_members",
  "link_code_attempts",
  "link_redeem_attempts",
  "match_stats",
  "payments",
  "purchase_ledger",
  "push_debug_log",
  "push_subscriptions",
  "screenshot_share_claims",
  "share_events",
  "subscriptions",
  "user_challenges",
  "user_equipped",
  "user_inventory",
  "user_keybinds",
  "user_presence",
  "user_roles",
  "wallets",
] as const;

/** Tables where the user appears under a role-specific id column. */
const TABLES_BY_ROLE_COLUMN: Array<[string, string]> = [
  ["bimbuck_transfers", "sender_id"],
  ["bimbuck_transfers", "recipient_id"],
  ["bplus_gifts", "purchaser_id"],
  ["bplus_gifts", "recipient_user_id"],
  ["bplus_gifts", "allocated_by"],
  ["discord_link_codes", "redeemed_by"],
  ["yapin_link_codes", "redeemed_by"],
  ["game_room_members", "account_id"],
  ["game_room_members", "auth_uid"],
  ["game_rooms", "host_uid"],
  ["bug_reports", "user_id"],
  ["bulletins", "author_id"],
  ["friendships", "requester_id"],
  ["friendships", "addressee_id"],
  ["games", "host_id"],
  ["how_to_videos", "author_id"],
  ["public_matches", "host_id"],
  ["referrals", "referrer_id"],
  ["referrals", "referred_id"],
  ["recruit_activations", "referrer_id"],
  ["recruit_activations", "referred_id"],
  ["discord_links", "bimyah_user_id"],
  ["yapin_links", "bimyah_user_id"],
];

/** Tables keyed by the account's email address instead of its id.
    suppressed_emails and email_send_log are deliberately NOT here
    (audit 2026-12-18 #49): suppression is a consent withdrawal that
    must survive account deletion, or delete/recreate with the same
    address mails an opted-out person again and resets the
    once-per-week whitelist cap the send log enforces. Both rows are
    keyed by email only and carry no account id. */
const TABLES_BY_EMAIL: Array<[string, string]> = [
  ["bug_reports", "user_email"],
  ["email_unsubscribe_tokens", "email"],
];

const STORAGE_BUCKETS = ["avatars", "card-backs"] as const;

async function deleteFrom(table: string, column: string, value: string) {
  const { error } = await db.from(table).delete().eq(column, value);
  if (error) {
    throw new Error(`Could not remove your data from ${table}: ${error.message}`);
  }
}

async function guardNoRecurringBilling(userId: string) {
  const { data: rows, error } = await db
    .from("subscriptions")
    .select("stripe_subscription_id, paypal_subscription_id, status")
    .eq("user_id", userId);
  if (error) {
    throw new Error(`Could not check your subscriptions: ${error.message}`);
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
      "Your account has a recurring Bimyah!+ subscription. Email info@playbimyah.com so we can cancel the billing first, then delete your account.",
    );
  }
}

async function removeStorageFiles(userId: string) {
  for (const bucket of STORAGE_BUCKETS) {
    // Page through the whole folder (audit L86): one list call
    // returns at most 100 entries, and files past that page used
    // to survive deletion.
    const paths: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const { data: entries, error: listError } = await supabaseAdmin.storage
        .from(bucket)
        .list(userId, { limit: 100, offset });
      if (listError) {
        throw new Error(`Could not list your files in ${bucket}: ${listError.message}`);
      }
      const page = (entries ?? []).filter((e) => e.id);
      paths.push(...page.map((e) => `${userId}/${e.name}`));
      if ((entries ?? []).length < 100) break;
    }
    if (paths.length === 0) continue;
    const { error: removeError } = await supabaseAdmin.storage
      .from(bucket)
      .remove(paths);
    if (removeError) {
      throw new Error(`Could not remove your files in ${bucket}: ${removeError.message}`);
    }
  }
}

/**
 * Reauthentication for irreversible deletion (audit M6). A hijacked
 * or unattended session alone must not be enough: accounts with a
 * password identity must prove the current password, verified
 * server-side against Supabase Auth. Discord-created accounts have
 * a synthetic undeliverable email and no password; for those the
 * typed DELETE confirmation is the interim control (flagged for a
 * product decision: an email-confirmation step would be stronger).
 */
async function verifyReauth(
  email: string | null,
  hasPasswordIdentity: boolean,
  password: string | undefined,
) {
  if (!hasPasswordIdentity) return;
  if (!email || !password) {
    throw new Error("Enter your current password to confirm deletion.");
  }
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Server configuration error.");
  const anon = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await anon.auth.signInWithPassword({ email, password });
  if (error || !data.user) {
    throw new Error("That password is not correct. Account not deleted.");
  }
  await anon.auth.signOut().catch(() => {});
}

export const deleteMyAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) =>
    z
      .object({
        confirm: z.literal("DELETE"),
        password: z.string().min(1).max(200).optional(),
      })
      .parse(d),
  )
  .handler(async ({ context, data }) => {
    const userId = context.userId;

    const { data: authRes } = await supabaseAdmin.auth.admin.getUserById(userId);
    const email = authRes?.user?.email ?? null;
    const hasPasswordIdentity = (authRes?.user?.identities ?? []).some(
      (i) => i.provider === "email",
    );
    await verifyReauth(email, hasPasswordIdentity, data.password);

    await guardNoRecurringBilling(userId);
    await removeStorageFiles(userId);

    for (const table of TABLES_BY_USER_ID) {
      await deleteFrom(table, "user_id", userId);
    }
    for (const [table, column] of TABLES_BY_ROLE_COLUMN) {
      await deleteFrom(table, column, userId);
    }
    if (email) {
      for (const [table, column] of TABLES_BY_EMAIL) {
        await deleteFrom(table, column, email);
      }
    }

    // game_match_results rows are shared history for every seat, so
    // the row stays but this account's id comes out of its seats
    // (audit 2026-12-18 #83).
    const { data: resultRows, error: resultErr } = await db
      .from("game_match_results")
      .select("code, match_number, seats")
      .contains("seats", [{ account_id: userId }]);
    if (resultErr) {
      throw new Error(`Could not anonymize match results: ${resultErr.message}`);
    }
    for (const row of resultRows ?? []) {
      const seats = (Array.isArray(row.seats) ? row.seats : []).map(
        (seat: Record<string, unknown>) =>
          seat.account_id === userId ? { ...seat, account_id: null } : seat,
      );
      const { error: seatErr } = await db
        .from("game_match_results")
        .update({ seats })
        .eq("code", row.code)
        .eq("match_number", row.match_number);
      if (seatErr) {
        throw new Error(`Could not anonymize match results: ${seatErr.message}`);
      }
    }

    await deleteFrom("profiles", "id", userId);

    const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (authError) {
      throw new Error(`Could not delete your account: ${authError.message}`);
    }

    return { ok: true };
  });
