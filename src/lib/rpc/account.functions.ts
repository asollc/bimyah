import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  anonymizeRetainedAccountRows,
  guardNoRecurringBilling,
  releaseLifetimeSlotsForUser,
  removeAuthorBulletinMedia,
  revokeDerivedAdmins,
} from "@/lib/server/optionalAdmin";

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
// payments, bplus_gifts, bimbuck_transfers and recruit_activations
// (as referrer) are retained anonymized, never deleted: they are
// what a later refund revokes a recipient grant from, and the
// once-per-recruit payout tombstone (audit 2026-12-25 #24/#25).
const TABLES_BY_ROLE_COLUMN: Array<[string, string]> = [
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

const STORAGE_BUCKETS = ["avatars", "card-backs", "bulletin-media"] as const;

async function deleteFrom(table: string, column: string, value: string) {
  const { error } = await db.from(table).delete().eq(column, value);
  if (error) {
    throw new Error(`Could not remove your data from ${table}: ${error.message}`);
  }
}

async function removeStorageFiles(userId: string) {
  for (const bucket of STORAGE_BUCKETS) {
    // Page through the whole folder (audit L86) and recurse into
    // subfolders (audit 2026-12-25 primitive): entries with a null
    // id are folders, and files nested under them used to survive
    // deletion because only the top level was listed.
    const paths: string[] = [];
    const folders = [userId];
    while (folders.length) {
      const folder = folders.pop() as string;
      for (let offset = 0; ; offset += 100) {
        const { data: entries, error: listError } = await supabaseAdmin.storage
          .from(bucket)
          .list(folder, { limit: 100, offset });
        if (listError) {
          throw new Error(`Could not list your files in ${bucket}: ${listError.message}`);
        }
        for (const e of entries ?? []) {
          if (e.id) paths.push(`${folder}/${e.name}`);
          else folders.push(`${folder}/${e.name}`);
        }
        if ((entries ?? []).length < 100) break;
      }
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

    // Fail closed (audit 2026-12-25 #88): a failed identity lookup
    // must never read as "passwordless, no reauth needed".
    const { data: authRes, error: authLookupErr } =
      await supabaseAdmin.auth.admin.getUserById(userId);
    if (authLookupErr || !authRes?.user) {
      throw new Error("Could not verify your account. Account not deleted.");
    }
    const email = authRes.user.email ?? null;
    const hasPasswordIdentity = (authRes.user.identities ?? []).some(
      (i) => i.provider === "email",
    );
    await verifyReauth(email, hasPasswordIdentity, data.password);

    await guardNoRecurringBilling(userId);
    // An admin deleting their own account revokes grants derived
    // from them first, exactly like demotion and admin-initiated
    // deletion (audit #1). Unconditional: a fallback-only admin
    // has no role row to gate on (audit #95).
    await revokeDerivedAdmins(userId);
    // Founding slot release (audit #89), retained financial rows
    // anonymized (audit #24/#25), authored bulletin media removed
    // before its rows go (audit #91).
    await releaseLifetimeSlotsForUser(userId);
    await anonymizeRetainedAccountRows(userId);
    await removeAuthorBulletinMedia(userId);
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

    // Final sweep (audit #90/#154/#155): rows recreated by a
    // concurrent session after their cleanup step (friend
    // requests, presence heartbeats, push sync, wallet credits)
    // are removed again immediately before the auth user goes.
    // The migration adds FK cascades as the durable backstop.
    await deleteFrom("friendships", "requester_id", userId);
    await deleteFrom("friendships", "addressee_id", userId);
    for (const table of [
      "push_subscriptions",
      "purchase_ledger",
      "user_equipped",
      "user_inventory",
      "user_presence",
      "wallets",
    ]) {
      await deleteFrom(table, "user_id", userId);
    }

    const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (authError) {
      throw new Error(`Could not delete your account: ${authError.message}`);
    }

    // Email-keyed token rows minted during cleanup (a concurrent
    // invite/whitelist send) must not outlive the account
    // (audit 2026-12-25 #161). Best-effort: the account is gone.
    if (email) {
      for (const [table, column] of TABLES_BY_EMAIL) {
        await db.from(table).delete().eq(column, email).then(
          () => {},
          () => {},
        );
      }
    }

    return { ok: true };
  });
