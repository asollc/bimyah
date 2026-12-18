import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

/** Anon client for public (unauthenticated) server functions. */
function getAnonClient() {
  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY!;
  return createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Throws 403 if the authenticated caller is not an admin.
 * Primary check is the user_roles admin row, looked up with the
 * service-role client (same pattern as bmart.functions.ts), because
 * handlers below use supabaseAdmin, which bypasses RLS entirely.
 * Ronya's email stays as a fallback so he is never locked out if his
 * role row is ever missing. */
async function assertAdmin(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (data) return;
  try {
    const { data: userRes } = await supabaseAdmin.auth.admin.getUserById(userId);
    // Interim hardening (audit 2026-12-18 #50): the fallback only
    // honors a CONFIRMED mailbox. Removing it entirely waits on
    // seeding/protecting the owner's user_roles row (SQL/decision),
    // since this fallback exists for the row-missing state.
    if (
      userRes?.user?.email?.toLowerCase() === "virtualboy38@yahoo.com" &&
      userRes.user.email_confirmed_at
    ) {
      return;
    }
  } catch {
    // Fall through to the role-check result below.
  }
  if (error) throw new Error("Role check failed");
  throw new Response("Forbidden", { status: 403 });
}

/* Grant attribution (audit 2026-12-18 #24): user_roles has no
   granted_by column, so who created/promoted an account is recorded
   in auth user_metadata until a migration adds real columns and an
   audit log. On demotion/deletion of an admin, admin grants derived
   from them are revoked by default, so a demoted admin cannot keep
   full admin through a self-created promoted alt. Accounts created
   or promoted before this tagging carry no attribution and are not
   covered; the migration is the durable fix. */
async function tagUserMetadata(userId: string, patch: Record<string, unknown>) {
  try {
    const { data: authRes } = await supabaseAdmin.auth.admin.getUserById(userId);
    await supabaseAdmin.auth.admin.updateUserById(userId, {
      user_metadata: { ...(authRes?.user?.user_metadata ?? {}), ...patch },
    });
  } catch {
    /* best-effort attribution */
  }
}

async function revokeDerivedAdmins(granterId: string): Promise<number> {
  let revoked = 0;
  for (let page = 1; page <= 20; page++) {
    const { data: usersRes, error } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage: 1000,
    });
    if (error) throw new Error(`Derived-admin sweep failed: ${error.message}`);
    const users = usersRes?.users ?? [];
    for (const u of users) {
      const meta = (u.user_metadata ?? {}) as Record<string, unknown>;
      if (
        u.id !== granterId &&
        (meta.admin_granted_by === granterId || meta.admin_created_by === granterId)
      ) {
        const { data: removed } = await supabaseAdmin
          .from("user_roles")
          .delete()
          .eq("user_id", u.id)
          .eq("role", "admin")
          .select("user_id");
        if (removed && removed.length > 0) revoked++;
      }
    }
    if (users.length < 1000) break;
  }
  return revoked;
}

// ---------- Lightweight: am I admin? (used by header) ----------
export const getMyAdminStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId, supabase } = context;
    const { data } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    return { is_admin: !!data };
  });

// ---------- Overview metrics ----------
export const getAdminOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // assertAdmin disabled - RLS policies enforce admin access via has_role()

    const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const [
      profilesCount,
      activeSubsCount,
      cfgRow,
      revenue30,
      gamesCount,
      lobbyCount,
      foundingCount,
      lifetimeRows,
      adminRoleRows,
    ] = await Promise.all([
      context.supabase.from("profiles").select("id", { count: "exact", head: true }),
      context.supabase
        .from("subscriptions")
        .select("id", { count: "exact", head: true })
        .eq("status", "active"),
      context.supabase
        .from("bplus_config")
        .select("lifetime_quota, lifetime_sold, lifetime_price_cents, monthly_price_cents, annual_price_cents")
        .eq("id", 1)
        .single(),
      context.supabase
        .from("payments")
        .select("amount_cents, currency, created_at, status")
        .eq("status", "completed")
        .gte("created_at", since30),
      context.supabase.from("games").select("id", { count: "exact", head: true }),
      context.supabase
        .from("games")
        .select("id", { count: "exact", head: true })
        .eq("status", "lobby"),
      context.supabase.from("founding_members").select("user_id", { count: "exact", head: true }),
      context.supabase
        .from("subscriptions")
        .select("user_id")
        .eq("plan", "lifetime")
        .eq("status", "active"),
      context.supabase.from("user_roles").select("user_id").eq("role", "admin"),
    ]);

    const revenueCents30 = (revenue30.data ?? []).reduce(
      (sum, row) => sum + (row.amount_cents ?? 0),
      0
    );

    // Live lifetime-sold count: real active lifetime subscriptions with
    // admin comps excluded (the bplus_config counter drifts; Ronya 2026-10-25).
    const liveSold = (() => {
      const rows = lifetimeRows.data;
      if (!rows) return cfgRow.data?.lifetime_sold ?? 0;
      const adminIds = new Set((adminRoleRows.data ?? []).map((r) => r.user_id));
      return rows.filter((r) => !adminIds.has(r.user_id)).length;
    })();

    return {
      total_users: profilesCount.count ?? 0,
      active_subs: activeSubsCount.count ?? 0,
      founding_members: foundingCount.count ?? 0,
      lifetime_quota: cfgRow.data?.lifetime_quota ?? 0,
      lifetime_sold: liveSold,
      lifetime_remaining: Math.max((cfgRow.data?.lifetime_quota ?? 0) - liveSold, 0),
      revenue_cents_30d: revenueCents30,
      payments_30d: (revenue30.data ?? []).length,
      games_total: gamesCount.count ?? 0,
      games_in_lobby: lobbyCount.count ?? 0,
    };
  });

// ---------- Subscriptions list ----------
const listSubsSchema = z.object({
  search: z.string().max(120).optional(),
  status: z.enum(["all", "active", "cancelled"]).default("all"),
  limit: z.number().int().min(1).max(200).default(50),
});

export const listSubscriptions = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => listSubsSchema.parse(d))
  .handler(async ({ context, data }) => {
    // assertAdmin disabled - RLS policies enforce admin access via has_role()
    let q = context.supabase
      .from("subscriptions")
      .select("id, user_id, plan, status, source, current_period_end, cancel_at_period_end, created_at")
      .order("created_at", { ascending: false })
      .limit(data.limit);
    if (data.status !== "all") q = q.eq("status", data.status);
    const { data: subs, error } = await q;
    if (error) throw new Error(error.message);

    const ids = Array.from(new Set((subs ?? []).map((s) => s.user_id)));
    const profilesById = new Map<string, { display_name: string }>();
    if (ids.length) {
      const { data: profs } = await context.supabase
        .from("profiles")
        .select("id, display_name")
        .in("id", ids);
      for (const p of profs ?? []) profilesById.set(p.id, { display_name: p.display_name });
    }
    const enriched = (subs ?? []).map((s) => ({
      ...s,
      display_name: profilesById.get(s.user_id)?.display_name ?? "(unknown)",
    }));
    const term = data.search?.trim().toLowerCase();
    const filtered = term
      ? enriched.filter(
          (r) =>
            r.display_name.toLowerCase().includes(term) ||
            r.user_id.toLowerCase().includes(term)
        )
      : enriched;
    return { rows: filtered };
  });

// ---------- Grant Bimyah!+ manually ----------
const grantSchema = z.object({
  user_id: z.string().uuid(),
  plan: z.enum(["lifetime", "monthly", "annual"]),
});
export const grantBplus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => grantSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Service-role writes after an explicit admin check (audit
    // 2026-12-18 #51/#86): RLS-only writes silently no-op for an
    // admin admitted without a user_roles row.
    await assertAdmin(context.userId);
    const { data: existing } = await supabaseAdmin
      .from("subscriptions")
      .select("id")
      .eq("user_id", data.user_id)
      .eq("status", "active")
      .maybeSingle();
    if (existing) throw new Error("User already has an active subscription");

    const periodEnd =
      data.plan === "monthly"
        ? new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString()
        : data.plan === "annual"
          ? new Date(Date.now() + 366 * 24 * 60 * 60 * 1000).toISOString()
          : null;

    const { error } = await supabaseAdmin.from("subscriptions").insert({
      user_id: data.user_id,
      plan: data.plan,
      status: "active",
      source: "admin_grant",
      current_period_end: periodEnd,
    });
    if (error) throw new Error(error.message);
    if (data.plan === "lifetime") {
      await supabaseAdmin
        .from("founding_members")
        .insert({ user_id: data.user_id })
        .select();
    }
    return { ok: true };
  });

// ---------- Revoke Bimyah!+ ----------
const revokeSchema = z.object({ subscription_id: z.string().uuid() });
export const revokeBplus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => revokeSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { data: target } = await supabaseAdmin
      .from("subscriptions")
      .select("user_id, plan")
      .eq("id", data.subscription_id)
      .maybeSingle();
    if (!target) throw new Error("Subscription not found");
    const { data: updated, error } = await supabaseAdmin
      .from("subscriptions")
      .update({
        status: "cancelled",
        cancelled_at: new Date().toISOString(),
        cancel_at_period_end: false,
      })
      .eq("id", data.subscription_id)
      .select("id");
    if (error) throw new Error(error.message);
    // Zero rows changed is a failure, never a silent success
    // (audit 2026-12-18 #51).
    if (!updated || updated.length === 0) {
      throw new Error("Revocation did not change any subscription");
    }
    // Revocation tombstone (audit M39): the Stripe webhook upsert and
    // entitlement re-syncs must not resurrect this row. Best-effort so
    // revoking still works before the migration adding revoked_at lands.
    await supabaseAdmin
      .from("subscriptions")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", data.subscription_id);
    // Founding status follows the lifetime grant (audit L19): remove it
    // when no other active lifetime row remains for the member.
    if (target.plan === "lifetime" && target.user_id) {
      const { data: remaining } = await supabaseAdmin
        .from("subscriptions")
        .select("id")
        .eq("user_id", target.user_id)
        .eq("plan", "lifetime")
        .eq("status", "active")
        .limit(1);
      if (!remaining || remaining.length === 0) {
        await supabaseAdmin
          .from("founding_members")
          .delete()
          .eq("user_id", target.user_id);
      }
    }
    return { ok: true };
  });

// ---------- Users list ----------
const listUsersSchema = z.object({
  search: z.string().max(120).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const listUsers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => listUsersSchema.parse(d))
  .handler(async ({ context, data }) => {
    // supabaseAdmin.auth.admin below bypasses RLS; admin check is mandatory.
    await assertAdmin(context.userId);
    let q = context.supabase
      .from("profiles")
      .select("id, display_name, avatar_url, created_at")
      .order("created_at", { ascending: false })
      .limit(data.limit);
    if (data.search?.trim()) {
      q = q.ilike("display_name", `%${data.search.trim()}%`);
    }
    const { data: profs, error } = await q;
    if (error) throw new Error(error.message);

    const ids = (profs ?? []).map((p) => p.id);
    const [rolesRes, subsRes, foundersRes, usersRes, refsRes] = await Promise.all([
      ids.length
        ? context.supabase.from("user_roles").select("user_id, role").in("user_id", ids)
        : Promise.resolve({ data: [] as { user_id: string; role: string }[] }),
      ids.length
        ? context.supabase
            .from("subscriptions")
            .select("user_id, plan, status")
            .in("user_id", ids)
            .eq("status", "active")
        : Promise.resolve({ data: [] as { user_id: string; plan: string; status: string }[] }),
      ids.length
        ? context.supabase.from("founding_members").select("user_id").in("user_id", ids)
        : Promise.resolve({ data: [] as { user_id: string }[] }),
      // auth.admin.listUsers requires the service role; on the user client it
      // errors and emails silently came back null for every member.
      supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
      ids.length
        ? context.supabase
            .from("referrals")
            .select("referrer_id, referred_id")
            .in("referred_id", ids)
        : Promise.resolve({ data: [] as { referrer_id: string; referred_id: string }[] }),
    ]);

    const rolesByUser = new Map<string, string[]>();
    for (const r of rolesRes.data ?? []) {
      const arr = rolesByUser.get(r.user_id) ?? [];
      arr.push(r.role);
      rolesByUser.set(r.user_id, arr);
    }
    const subByUser = new Map<string, { plan: string; status: string }>();
    for (const s of subsRes.data ?? []) subByUser.set(s.user_id, { plan: s.plan, status: s.status });
    const founders = new Set((foundersRes.data ?? []).map((f) => f.user_id));
    const emailByUser = new Map<string, string | null>();
    const authCreatedByUser = new Map<string, string>();
    for (const u of usersRes.data?.users ?? []) {
      emailByUser.set(u.id, u.email ?? null);
      if (u.created_at) authCreatedByUser.set(u.id, u.created_at);
    }

    const sponsorIdByUser = new Map<string, string>();
    for (const r of refsRes.data ?? []) sponsorIdByUser.set(r.referred_id, r.referrer_id);
    const sponsorIds = Array.from(new Set(sponsorIdByUser.values()));
    const sponsorNameById = new Map<string, string>();
    if (sponsorIds.length) {
      const { data: sponsors } = await context.supabase
        .from("profiles")
        .select("id, display_name")
        .in("id", sponsorIds);
      for (const p of sponsors ?? []) sponsorNameById.set(p.id, p.display_name);
    }

    return {
      rows: (profs ?? []).map((p) => ({
        ...p,
        // True join date from the auth account; profiles.created_at is the
        // 2026-10-16 restore stamp for members who joined before it.
        created_at: authCreatedByUser.get(p.id) ?? p.created_at,
        email: emailByUser.get(p.id) ?? null,
        roles: rolesByUser.get(p.id) ?? ["user"],
        active_plan: subByUser.get(p.id)?.plan ?? null,
        founding_member: founders.has(p.id),
        sponsor: sponsorIdByUser.has(p.id)
          ? sponsorNameById.get(sponsorIdByUser.get(p.id)!) ?? null
          : null,
      })),
    };
  });


// ---------- Create account (admin) ----------
// Added at Ronya's request (2026-10-24): create member accounts directly
// from the admin dashboard. The account is created pre-confirmed
// (email_confirm: true) so it can sign in immediately; the profile and
// default 'user' role come from the handle_new_user trigger, which reads
// display_name from user metadata exactly like a public signup.
const createUserSchema = z.object({
  email: z.string().email().max(254),
  display_name: z.string().trim().min(1).max(14),
  password: z.string().min(6).max(72),
});
export const adminCreateUser = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => createUserSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Service-role createUser bypasses RLS, so the admin check is mandatory.
    await assertAdmin(context.userId);
    const email = data.email.trim().toLowerCase();
    const { data: created, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password: data.password,
      email_confirm: true,
      user_metadata: {
        display_name: data.display_name,
        admin_created_by: context.userId,
      },
    });
    if (error) throw new Error(error.message);
    // The trigger creates the profile synchronously; read it back so the UI
    // can show the final (possibly de-duplicated) display name.
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id, display_name")
      .eq("id", created.user.id)
      .maybeSingle();
    return {
      ok: true,
      user_id: created.user.id,
      email,
      display_name: profile?.display_name ?? data.display_name,
    };
  });

// ---------- Promote / demote admin ----------
const roleSchema = z.object({
  user_id: z.string().uuid(),
  make_admin: z.boolean(),
});
export const setAdminRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => roleSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    if (data.user_id === context.userId && !data.make_admin) {
      throw new Error("You cannot demote yourself");
    }
    if (data.make_admin) {
      const { error } = await supabaseAdmin
        .from("user_roles")
        .insert({ user_id: data.user_id, role: "admin" });
      if (error && !error.message.includes("duplicate")) throw new Error(error.message);
      await tagUserMetadata(data.user_id, { admin_granted_by: context.userId });
      return { ok: true, derived_revoked: 0 };
    }
    const { data: existing } = await supabaseAdmin
      .from("user_roles")
      .select("user_id")
      .eq("user_id", data.user_id)
      .eq("role", "admin")
      .maybeSingle();
    if (!existing) throw new Error("That user is not an admin");
    const { data: removed, error } = await supabaseAdmin
      .from("user_roles")
      .delete()
      .eq("user_id", data.user_id)
      .eq("role", "admin")
      .select("user_id");
    if (error) throw new Error(error.message);
    if (!removed || removed.length === 0) {
      throw new Error("Demotion did not change any role row");
    }
    // Revoke admin grants this admin derived (created/promoted
    // accounts) so demotion actually ends their admin access
    // (audit 2026-12-18 #24).
    const derived_revoked = await revokeDerivedAdmins(data.user_id);
    return { ok: true, derived_revoked };
  });

// ---------- Toggle founding member ----------
const founderSchema = z.object({
  user_id: z.string().uuid(),
  grant: z.boolean(),
});
export const setFoundingMember = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => founderSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { data: existing } = await supabaseAdmin
      .from("founding_members")
      .select("user_id")
      .eq("user_id", data.user_id)
      .maybeSingle();
    if (data.grant) {
      if (existing) return { ok: true };
      const { data: inserted, error } = await supabaseAdmin
        .from("founding_members")
        .insert({ user_id: data.user_id })
        .select("user_id");
      if (error) throw new Error(error.message);
      if (!inserted || inserted.length === 0) {
        throw new Error("Founding grant did not change any row");
      }
    } else {
      if (!existing) return { ok: true };
      const { data: removed, error } = await supabaseAdmin
        .from("founding_members")
        .delete()
        .eq("user_id", data.user_id)
        .select("user_id");
      if (error) throw new Error(error.message);
      if (!removed || removed.length === 0) {
        throw new Error("Founding removal did not change any row");
      }
    }
    return { ok: true };
  });

// ---------- Pricing & quota config ----------
const cfgSchema = z.object({
  lifetime_quota: z.number().int().min(0).max(1_000_000),
  lifetime_price_cents: z.number().int().min(0).max(10_000_000),
  monthly_price_cents: z.number().int().min(0).max(10_000_000),
  annual_price_cents: z.number().int().min(0).max(10_000_000),
});
export const updateBplusConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => cfgSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { data: updated, error } = await supabaseAdmin
      .from("bplus_config")
      .update({
        lifetime_quota: data.lifetime_quota,
        lifetime_price_cents: data.lifetime_price_cents,
        monthly_price_cents: data.monthly_price_cents,
        annual_price_cents: data.annual_price_cents,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) {
      throw new Error("Config update did not change any row");
    }
    return { ok: true };
  });

export const getAdminBplusConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // assertAdmin disabled - RLS policies enforce admin access via has_role()
    const { data, error } = await context.supabase
      .from("bplus_config")
      .select("lifetime_quota, lifetime_sold, lifetime_price_cents, monthly_price_cents, annual_price_cents, updated_at")
      .eq("id", 1)
      .single();
    if (error) throw new Error(error.message);
    return data;
  });

// ---------- Share tracking ----------
const recordShareSchema = z.object({
  method: z.enum(["web_share", "clipboard", "referral"]),
  source: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/).default("home"),
  user_id: z.string().uuid().nullable().optional(),
});
export const recordShareEvent = createServerFn({ method: "POST" })
  .inputValidator((d) => recordShareSchema.parse(d))
  .handler(async ({ data }) => {
    // Unauthenticated by design (guests share too), so bound it by
    // client IP instead of letting anyone forge unlimited rows (L18).
    const { getRequest } = await import("@tanstack/react-start/server");
    const headers = getRequest()?.headers;
    const ip =
      headers?.get("cf-connecting-ip") ??
      headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";
    if (!(await checkRateLimit(`share-event:${ip}`, 30, 3600))) {
      throw new Error("Too many share events. Please wait a bit.");
    }
    const anon = getAnonClient();
    const { error } = await anon.from("share_events").insert({
      user_id: data.user_id ?? null,
      method: data.method,
      source: data.source,
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

// ---------- Referral visits ----------
const referralVisitSchema = z.object({
  username: z.string().min(1).max(64),
});
export const recordReferralVisit = createServerFn({ method: "POST" })
  .inputValidator((d) => referralVisitSchema.parse(d))
  .handler(async ({ data }) => {
    const anon = getAnonClient();
    const { data: prof } = await anon
      .from("profiles")
      .select("id, display_name")
      .ilike("display_name", data.username)
      .maybeSingle();
    if (!prof) return { ok: false, found: false };
    const { error } = await anon.from("share_events").insert({
      user_id: prof.id,
      method: "referral",
      source: "referral_link",
    });
    if (error) throw new Error(error.message);
    return { ok: true, found: true };
  });

export const getShareStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // assertAdmin disabled - RLS policies enforce admin access via has_role()
    const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const since7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const [totalRes, last30Res, last7Res, recentRes] = await Promise.all([
      context.supabase.from("share_events").select("id", { count: "exact", head: true }),
      context.supabase
        .from("share_events")
        .select("method", { count: "exact" })
        .gte("created_at", since30),
      context.supabase
        .from("share_events")
        .select("id", { count: "exact", head: true })
        .gte("created_at", since7),
      context.supabase
        .from("share_events")
        .select("id, user_id, method, source, created_at")
        .order("created_at", { ascending: false })
        .limit(50),
    ]);

    const byMethod30: Record<string, number> = { web_share: 0, clipboard: 0 };
    for (const row of last30Res.data ?? []) {
      byMethod30[row.method] = (byMethod30[row.method] ?? 0) + 1;
    }

    const userIds = Array.from(
      new Set((recentRes.data ?? []).map((r) => r.user_id).filter((v): v is string => !!v))
    );
    const nameById = new Map<string, string>();
    if (userIds.length) {
      const { data: profs } = await context.supabase
        .from("profiles")
        .select("id, display_name")
        .in("id", userIds);
      for (const p of profs ?? []) nameById.set(p.id, p.display_name);
    }

    return {
      total: totalRes.count ?? 0,
      last_30d: (last30Res.data ?? []).length,
      last_7d: last7Res.count ?? 0,
      web_share_30d: byMethod30.web_share ?? 0,
      clipboard_30d: byMethod30.clipboard ?? 0,
      recent: (recentRes.data ?? []).map((r) => ({
        ...r,
        display_name: r.user_id ? (nameById.get(r.user_id) ?? "(unknown)") : "Anonymous",
      })),
    };
  });

// ---------- Per-user admin profile editor ----------
const userIdSchema = z.object({ user_id: z.string().uuid() });

export const getAdminUserDetail = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => userIdSchema.parse(d))
  .handler(async ({ context, data }) => {
    // supabaseAdmin.auth.admin below bypasses RLS; admin check is mandatory.
    await assertAdmin(context.userId);
    const [profileRes, rolesRes, subRes, founderRes, cardBackRes, userRes] = await Promise.all([
      context.supabase
        .from("profiles")
        .select("id, display_name, avatar_url, created_at")
        .eq("id", data.user_id)
        .maybeSingle(),
      context.supabase.from("user_roles").select("role").eq("user_id", data.user_id),
      context.supabase
        .from("subscriptions")
        .select("plan, status")
        .eq("user_id", data.user_id)
        .eq("status", "active")
        .maybeSingle(),
      context.supabase
        .from("founding_members")
        .select("user_id")
        .eq("user_id", data.user_id)
        .maybeSingle(),
      context.supabase
        .from("card_backs")
        .select("image_url")
        .eq("user_id", data.user_id)
        .eq("is_active", true)
        .maybeSingle(),
      // Email lives in auth.users; only the service-role client can read it.
      // (Was a hardcoded null stub, which is why every member showed
      // "(no email)" in the admin profile view.)
      supabaseAdmin.auth.admin
        .getUserById(data.user_id)
        .then((r) => ({
          data: {
            user: r.data.user
              ? {
                  email: (r.data.user.email as string | undefined) ?? null,
                  // auth created_at is the true join date; profiles.created_at
                  // is the 2026-10-16 DB-restore stamp for pre-restore members.
                  created_at: (r.data.user.created_at as string | undefined) ?? null,
                }
              : null,
          },
        }))
        .catch(() => ({
          data: { user: null as { email: string | null; created_at: string | null } | null },
        })),
    ]);
    if (!profileRes.data) throw new Error("User not found");
    return {
      id: profileRes.data.id,
      display_name: profileRes.data.display_name,
      avatar_url: profileRes.data.avatar_url as string | null,
      created_at: userRes.data?.user?.created_at ?? profileRes.data.created_at,
      email: userRes.data?.user?.email ?? null,
      roles: (rolesRes.data ?? []).map((r) => r.role),
      active_plan: subRes.data?.plan ?? null,
      founding_member: !!founderRes.data,
      active_card_back_url: (cardBackRes.data?.image_url as string | undefined) ?? null,
    };
  });

const setAvatarSchema = z.object({
  user_id: z.string().uuid(),
  avatar_url: z.string().url().max(2048).nullable(),
});
export const adminSetAvatar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => setAvatarSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Own-row RLS would let any user call this on themself, bypassing
    // the Bimyah!+ avatar gate, so the admin check is explicit (L17).
    await assertAdmin(context.userId);
    const { data: updated, error } = await supabaseAdmin
      .from("profiles")
      .update({ avatar_url: data.avatar_url })
      .eq("id", data.user_id)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) throw new Error("User not found");
    await tagUserMetadata(data.user_id, {
      avatar_source: data.avatar_url ? "admin" : null,
    });
    return { ok: true };
  });

const setDisplayNameSchema = z.object({
  user_id: z.string().uuid(),
  display_name: z.string().min(1).max(14).regex(/^[\S ]+$/, "Invalid characters"),
});
export const adminSetDisplayName = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => setDisplayNameSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const trimmed = data.display_name.trim();
    if (!trimmed) throw new Error("Display name cannot be empty");
    const { data: existing } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .ilike("display_name", trimmed)
      .neq("id", data.user_id)
      .maybeSingle();
    if (existing) throw new Error("That display name is already taken");
    const { data: updated, error } = await supabaseAdmin
      .from("profiles")
      .update({ display_name: trimmed })
      .eq("id", data.user_id)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) throw new Error("User not found");
    return { ok: true };
  });

const setCardBackSchema = z.object({
  user_id: z.string().uuid(),
  image_url: z.string().url().max(2048),
});
export const adminSetCardBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => setCardBackSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    await supabaseAdmin
      .from("card_backs")
      .update({ is_active: false })
      .eq("user_id", data.user_id)
      .eq("is_active", true);
    const { data: inserted, error } = await supabaseAdmin
      .from("card_backs")
      .insert({ user_id: data.user_id, image_url: data.image_url, is_active: true })
      .select("id");
    if (error) throw new Error(error.message);
    if (!inserted || inserted.length === 0) {
      throw new Error("Card back was not saved");
    }
    return { ok: true };
  });

export const adminClearCardBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => userIdSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    await supabaseAdmin
      .from("card_backs")
      .update({ is_active: false })
      .eq("user_id", data.user_id)
      .eq("is_active", true);
    return { ok: true };
  });

const uploadSchema = z.object({
  user_id: z.string().uuid(),
  bucket: z.enum(["avatars", "card-backs"]),
  filename: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  // ~5 MB decoded (the larger bucket cap), bounded pre-decode.
  content_base64: z.string().min(1).max(7_000_000),
  content_type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
});
export const adminUploadAsset = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => uploadSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Admin check and the schema length cap both run before the
    // base64 body is decoded (audit L87).
    await assertAdmin(context.userId);
    const buffer = Buffer.from(data.content_base64, "base64");
    const maxBytes = data.bucket === "avatars" ? 2 * 1024 * 1024 : 5 * 1024 * 1024;
    if (buffer.byteLength > maxBytes) {
      throw new Error(`File too large (max ${Math.floor(maxBytes / 1024 / 1024)} MB)`);
    }
    const path = `${data.user_id}/${data.filename}`;
    const { error: upErr } = await supabaseAdmin.storage
      .from(data.bucket)
      .upload(path, buffer, { upsert: true, contentType: data.content_type });
    if (upErr) throw new Error(upErr.message);
    const { data: pub } = supabaseAdmin.storage.from(data.bucket).getPublicUrl(path);
    return { url: pub.publicUrl };
  });

// ---------- Delete user account (permanent) ----------
const deleteUserSchema = z.object({
  user_id: z.string().uuid(),
  confirm: z.literal("DELETE"),
});
export const deleteUserAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => deleteUserSchema.parse(d))
  .handler(async ({ context, data }) => {
    // Service-role deletes below bypass RLS; admin check is mandatory.
    await assertAdmin(context.userId);
    if (data.user_id === context.userId) {
      throw new Error("You cannot delete your own account");
    }

    const uid = data.user_id;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabaseAdmin as any;

    // If the target is an admin, revoke grants derived from them
    // first (audit 2026-12-18 #24), same as demotion.
    const { data: targetRole } = await supabaseAdmin
      .from("user_roles")
      .select("user_id")
      .eq("user_id", uid)
      .eq("role", "admin")
      .maybeSingle();
    if (targetRole) await revokeDerivedAdmins(uid);

    const { data: targetAuth } = await supabaseAdmin.auth.admin.getUserById(uid);
    const targetEmail = targetAuth?.user?.email ?? null;

    // Same exhaustive inventory as self-service deletion
    // (account.functions.ts), not the old ~20-table subset (audit
    // 2026-12-18 #85). suppressed_emails and email_send_log are
    // retained on purpose: suppression must survive deletion (#49).
    const byUserId = [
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
    ];
    const byRoleColumn: Array<[string, string]> = [
      ["bimbuck_transfers", "sender_id"],
      ["bimbuck_transfers", "recipient_id"],
      ["bplus_gifts", "purchaser_id"],
      ["bplus_gifts", "recipient_user_id"],
      ["bplus_gifts", "allocated_by"],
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
      ["discord_link_codes", "redeemed_by"],
      ["yapin_link_codes", "redeemed_by"],
      ["game_room_members", "account_id"],
      ["game_room_members", "auth_uid"],
      ["game_rooms", "host_uid"],
    ];

    const failures: string[] = [];
    const deleteFrom = async (table: string, column: string, value: string) => {
      const { error } = await db.from(table).delete().eq(column, value);
      if (error) failures.push(`${table}: ${error.message}`);
    };
    for (const table of byUserId) await deleteFrom(table, "user_id", uid);
    for (const [table, column] of byRoleColumn) await deleteFrom(table, column, uid);
    if (targetEmail) {
      await deleteFrom("bug_reports", "user_email", targetEmail);
      await deleteFrom("email_unsubscribe_tokens", "email", targetEmail);
    }

    // Shared match history stays; this account's id comes out of
    // the seats (same as self-service deletion, #83).
    const { data: resultRows, error: resultErr } = await db
      .from("game_match_results")
      .select("code, match_number, seats")
      .contains("seats", [{ account_id: uid }]);
    if (resultErr) {
      failures.push(`game_match_results: ${resultErr.message}`);
    } else {
      for (const row of resultRows ?? []) {
        const seats = (Array.isArray(row.seats) ? row.seats : []).map(
          (seat: Record<string, unknown>) =>
            seat.account_id === uid ? { ...seat, account_id: null } : seat,
        );
        const { error: seatErr } = await db
          .from("game_match_results")
          .update({ seats })
          .eq("code", row.code)
          .eq("match_number", row.match_number);
        if (seatErr) failures.push(`game_match_results: ${seatErr.message}`);
      }
    }

    await deleteFrom("profiles", "id", uid);

    // Storage: page through the whole folder in each bucket; one
    // list call returns at most 100 entries (#85).
    for (const bucket of ["avatars", "card-backs"] as const) {
      const paths: string[] = [];
      for (let offset = 0; ; offset += 100) {
        const { data: entries, error: listError } = await supabaseAdmin.storage
          .from(bucket)
          .list(uid, { limit: 100, offset });
        if (listError) {
          failures.push(`${bucket}: ${listError.message}`);
          break;
        }
        const page = (entries ?? []).filter((e) => e.id);
        paths.push(...page.map((e) => `${uid}/${e.name}`));
        if ((entries ?? []).length < 100) break;
      }
      if (paths.length > 0) {
        const { error: removeError } = await supabaseAdmin.storage
          .from(bucket)
          .remove(paths);
        if (removeError) failures.push(`${bucket}: ${removeError.message}`);
      }
    }

    // Failures are surfaced, not swallowed, and the auth user is
    // kept so the admin can retry the cleanup (#85).
    if (failures.length > 0) {
      throw new Error(
        `Account data cleanup incomplete, auth user kept for retry: ${failures.join("; ")}`,
      );
    }

    // Re-authorize immediately before the irreversible step: a
    // caller demoted mid-cleanup must not finish the deletion
    // (audit 2026-12-18 #87).
    await assertAdmin(context.userId);
    const { error: authErr } = await supabaseAdmin.auth.admin.deleteUser(uid);
    if (authErr) throw new Error(authErr.message);

    return { ok: true };
  });
