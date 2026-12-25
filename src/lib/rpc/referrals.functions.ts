import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

const claimSchema = z.object({
  username: z.string().min(1).max(64),
});

/**
 * Called by a newly-signed-in user when they have a `bimyah_referrer`
 * value stored locally. Idempotent: each referred user can only have
 * a single sponsor row.
 */
export const claimReferral = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => claimSchema.parse(d))
  .handler(async ({ context, data }) => {
    const referredId = context.userId;
    if (!(await checkRateLimit(`claim-referral:${referredId}`, 10, 3600))) {
      throw new Error("Too many referral attempts. Try again in a bit.");
    }

    // Account-age bound (audit 2026-12-25 #64): the client only
    // claims within a week of signup, but a direct call must not
    // let an old account gain a sponsor (and its rewards) later.
    const { data: me, error: meErr } =
      await supabaseAdmin.auth.admin.getUserById(referredId);
    if (meErr || !me?.user) throw new Error("Account lookup failed");
    const createdAt = Date.parse(me.user.created_at ?? "");
    if (
      !Number.isFinite(createdAt) ||
      Date.now() - createdAt > 7 * 24 * 60 * 60 * 1000
    ) {
      return { ok: false, claimed: false, reason: "too_old" };
    }

    // Already has a sponsor? Nothing to do.
    const { data: existing } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referred_id", referredId)
      .maybeSingle();
    if (existing) return { ok: true, claimed: false };

    // Resolve sponsor -> user id. A UUID resolves by id, which is
    // immune to display-name reuse after deletion (audit
    // 2026-12-18 #158); bare display names still resolve for links
    // already in circulation until the client switches link format
    // and deleted names are tombstoned (product/SQL decision).
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        data.username,
      );
    const { data: refProfile } = isUuid
      ? await supabaseAdmin
          .from("profiles")
          .select("id")
          .eq("id", data.username)
          .maybeSingle()
      : await supabaseAdmin
          .from("profiles")
          .select("id")
          .ilike("display_name", data.username.replace(/[\\%_]/g, (c) => `\\${c}`))
          .maybeSingle();
    if (!refProfile) return { ok: false, claimed: false, reason: "not_found" };
    if (refProfile.id === referredId) {
      return { ok: false, claimed: false, reason: "self" };
    }

    const { error } = await supabaseAdmin.from("referrals").insert({
      referrer_id: refProfile.id,
      referred_id: referredId,
    });
    if (error && !error.message.includes("duplicate")) {
      throw new Error(error.message);
    }
    return { ok: true, claimed: true };
  });

export const getMySponsor = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data: ref } = await supabaseAdmin
      .from("referrals")
      .select("referrer_id")
      .eq("referred_id", context.userId)
      .maybeSingle();
    if (!ref) return { sponsor: null as string | null };
    const { data: prof } = await supabaseAdmin
      .from("profiles")
      .select("display_name")
      .eq("id", ref.referrer_id)
      .maybeSingle();
    return { sponsor: prof?.display_name ?? null };
  });

const assignSchema = z.object({
  user_id: z.string().uuid(),
  sponsor_username: z.string().min(1).max(64),
});

/** Admin-only: assign (or reassign) a sponsor for a given user. */
export const adminAssignSponsor = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => assignSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Authorize admin
    const { data: roleRow } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", context.userId)
      .eq("role", "admin")
      .maybeSingle();
    if (!roleRow) throw new Response("Forbidden", { status: 403 });

    const { data: sponsorProf } = await supabaseAdmin
      .from("profiles")
      .select("id, display_name")
      .ilike("display_name", data.sponsor_username.replace(/[\\%_]/g, (c) => `\\${c}`))
      .maybeSingle();
    if (!sponsorProf) throw new Error("Sponsor username not found");
    if (sponsorProf.id === data.user_id) throw new Error("A user cannot sponsor themselves");

    // Upsert: remove any existing sponsor row for this user, then insert.
    await supabaseAdmin.from("referrals").delete().eq("referred_id", data.user_id);
    const { error } = await supabaseAdmin.from("referrals").insert({
      referrer_id: sponsorProf.id,
      referred_id: data.user_id,
    });
    if (error) throw new Error(error.message);
    return { ok: true, sponsor: sponsorProf.display_name };
  });

export const getMyReferrals = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data: refs, error } = await supabaseAdmin
      .from("referrals")
      .select("referred_id, created_at")
      .eq("referrer_id", context.userId)
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);

    const ids = (refs ?? []).map((r) => r.referred_id);
    if (!ids.length) return { rows: [] as Array<{
      user_id: string;
      display_name: string;
      joined_at: string;
      is_plus: boolean;
      active: boolean;
    }> };

    const [profsRes, subsRes, actsRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("id, display_name").in("id", ids),
      supabaseAdmin
        .from("subscriptions")
        .select("user_id")
        .eq("status", "active")
        .in("user_id", ids),
      // Active recruits (Ronya 2026-11-03): a referral turns active
      // when the referred player completes a game with at least one
      // other human player (see reportMatchForChallenges).
      supabaseAdmin
        .from("recruit_activations")
        .select("referred_id")
        .in("referred_id", ids),
    ]);

    const nameById = new Map<string, string>();
    for (const p of profsRes.data ?? []) nameById.set(p.id, p.display_name);
    const plusSet = new Set((subsRes.data ?? []).map((s) => s.user_id));
    const activeSet = new Set((actsRes.data ?? []).map((a) => a.referred_id));

    return {
      rows: (refs ?? []).map((r) => ({
        user_id: r.referred_id,
        display_name: nameById.get(r.referred_id) ?? "(unknown)",
        joined_at: r.created_at,
        is_plus: plusSet.has(r.referred_id),
        active: activeSet.has(r.referred_id),
      })),
    };
  });

/**
 * Screenshot share reward (Ronya 2026-11-03, proof rule 2026-12-24):
 * a signed-in player who shares a game screenshot publicly earns 50
 * Bimbits, once per day. The player posts the link to their shared
 * post and the server automatically verifies the link is public and
 * about Bimyah before any award (shareProof.server.ts). Platforms
 * that cannot be verified automatically go to manual review in the
 * admin Shares tab and earn nothing until approved. One post link
 * can only ever earn once, and the unique (user_id, claim_date) row
 * is the daily cap. A rejected link records nothing, so the player
 * can fix the link and submit again the same day.
 */
const shareClaimSchema = z.object({
  post_url: z.string().min(8).max(500),
});

export const claimScreenshotShare = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => shareClaimSchema.parse(d))
  .handler(async ({ context, data }) => {
    if (
      !(await checkRateLimit(
        `share-claim:${context.userId}`,
        10,
        3600,
      ))
    ) {
      throw new Error("Too many share submissions. Try again in a bit.");
    }
    const { verifySharePost } = await import(
      "@/lib/server/shareProof.server"
    );
    const proof = await verifySharePost(data.post_url);
    if (proof.status === "rejected") {
      return {
        claimed: false,
        status: "rejected" as const,
        reason: proof.reason,
        amount: 0,
      };
    }
    const today = new Date().toISOString().slice(0, 10);
    // A claim an admin rejected frees the day: the player can submit
    // a different post link. Verified and pending claims still hold
    // the day, and a link that already earned stays blocked by the
    // unique post_url index.
    await supabaseAdmin
      .from("screenshot_share_claims")
      .delete()
      .eq("user_id", context.userId)
      .eq("claim_date", today)
      .eq("verification_status", "rejected");
    // Insert and credit in one transaction (audit 2026-12-25
    // #114/#163): a credit failure cannot strand a verified unpaid
    // claim, and a claim landing after account deletion is refused
    // inside the same transaction that would credit it.
    const { data: outcome, error } = await supabaseAdmin.rpc(
      "insert_share_claim" as never,
      {
        _user_id: context.userId,
        _claim_date: today,
        _post_url: proof.normalizedUrl,
        _post_platform: proof.platform,
        _status: proof.status,
      } as never,
    );
    if (error) throw new Error(error.message);
    if (outcome === "duplicate" || outcome === "no_account") {
      return {
        claimed: false,
        status: "duplicate" as const,
        reason:
          "That post link was already used, or you already claimed today's share reward.",
        amount: 0,
      };
    }
    if (proof.status === "pending_review") {
      return {
        claimed: false,
        status: "pending_review" as const,
        reason: proof.reason,
        amount: 0,
      };
    }
    return {
      claimed: true,
      status: "verified" as const,
      reason: proof.reason,
      amount: 50,
    };
  });

/** Today's share claim state for the signed-in player, so the
 *  Referrals tab can show verified, pending review, or the form. */
export const getMyScreenshotShareStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const today = new Date().toISOString().slice(0, 10);
    const { data } = await supabaseAdmin
      .from("screenshot_share_claims")
      .select("verification_status, post_url, post_platform, created_at")
      .eq("user_id", context.userId)
      .eq("claim_date", today)
      .maybeSingle();
    return {
      status: (data?.verification_status ?? null) as
        | "legacy"
        | "verified"
        | "pending_review"
        | "rejected"
        | null,
      post_url: data?.post_url ?? null,
      post_platform: data?.post_platform ?? null,
    };
  });
