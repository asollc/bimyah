// Discord Premium Apps entitlement reconciliation (audit decision
// 17, 2026-12-24).
//
// One code path serves both the player-triggered sync
// (POST /api/discord/entitlements) and the daily periodic job
// (POST /api/discord/reconcile-entitlements, driven by pg_cron), so
// a refunded or ended entitlement reconciles the same way whether
// or not the player ever syncs again.
//
// Safety rules, carried over from the 2026-12-18 audit (#27/#28):
// - Absence alone never cancels. A truncated or glitched Discord
//   response must not strip a paying member. Only an entitlement
//   Discord reports as deleted or ended, with no live entitlement
//   for the same plan, cancels the discord-source row.
// - A failed Discord lookup skips the player entirely. No grants,
//   no revokes, on unverified data.
// - One entitlement, one Bimyah account. An active row on another
//   account holding the same entitlement blocks the grant.
// - Admin-revoked Discord grants stay revoked for the same
//   entitlement; a genuinely new purchase starts after the
//   cancellation and is allowed through.
// - Monthly/annual grants with no ends_at get a capped period end
//   (35/370 days, refreshed while Discord reports them live)
//   instead of never expiring. Lifetime grants honour ends_at when
//   Discord sends one. currentEntitlement also honours
//   current_period_end for every plan, lifetime included.
// - Every write is idempotent: re-running with the same Discord
//   answer changes nothing and grants nothing twice.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";

const DISCORD_API = "https://discord.com/api/v10";

export type SkuGrant =
  | { kind: "bplus"; plan: "lifetime" | "monthly" | "annual" }
  | { kind: "bimbucks"; amount: number };

export type DiscordEntitlement = {
  id: string;
  sku_id: string;
  deleted?: boolean;
  starts_at?: string | null;
  ends_at?: string | null;
};

export type SubscriptionRow = {
  id: string;
  user_id?: string;
  status: string | null;
  source: string | null;
  current_period_end: string | null;
  cancelled_at: string | null;
  updated_at: string | null;
  price_id: string | null;
  discord_user_id?: string | null;
  revoked_at?: string | null;
};

export type ReconcileTarget = {
  userId: string;
  discordId: string;
  /** True when the pair came from a live discord_links row. Link
   *  derived targets re-verify the binding before granting (#37);
   *  stamped-only targets are holders who unlinked after buying. */
  viaLink?: boolean;
};

/** Merge link targets and subscription-stamped targets keyed by the
 *  (user, discord id) pair, never by user alone (#34): after a
 *  relink, the old Discord id stamped on an active row must still
 *  reconcile so a refund there cancels the grant. */
export function mergeReconcileTargets(
  links: Array<{ userId: string; discordId: string }>,
  stamped: Array<{ userId: string; discordId: string }>,
): ReconcileTarget[] {
  const targets = new Map<string, ReconcileTarget>();
  for (const t of links) {
    targets.set(`${t.userId}:${t.discordId}`, { ...t, viaLink: true });
  }
  for (const t of stamped) {
    const key = `${t.userId}:${t.discordId}`;
    if (!targets.has(key)) targets.set(key, { ...t, viaLink: false });
  }
  return [...targets.values()].sort((a, b) =>
    `${a.userId}:${a.discordId}`.localeCompare(`${b.userId}:${b.discordId}`),
  );
}

export function getSkuMap(): Record<string, SkuGrant> {
  try {
    const raw = process.env.DISCORD_SKU_MAP ?? "{}";
    return JSON.parse(raw) as Record<string, SkuGrant>;
  } catch {
    return {};
  }
}

export function discordEntitlementsConfigured(): boolean {
  return Boolean(
    process.env.DISCORD_BOT_TOKEN &&
      process.env.DISCORD_CLIENT_ID &&
      Object.keys(getSkuMap()).length > 0,
  );
}

/** Classify mapped B+ entitlements live vs dead for one player. */
export function classifyEntitlements(
  entitlements: readonly DiscordEntitlement[],
  skuMap: Record<string, SkuGrant>,
  now: number,
): { livePlans: Set<string>; deadPlans: Set<string> } {
  const livePlans = new Set<string>();
  const deadPlans = new Set<string>();
  for (const ent of entitlements) {
    const grant = skuMap[String(ent.sku_id)];
    if (!grant || grant.kind !== "bplus") continue;
    const dead =
      Boolean(ent.deleted) ||
      (ent.ends_at !== null &&
        ent.ends_at !== undefined &&
        Date.parse(ent.ends_at) <= now);
    (dead ? deadPlans : livePlans).add(grant.plan);
  }
  return { livePlans, deadPlans };
}

/** Stored period end for a live entitlement. */
export function periodEndFor(
  grant: { kind: "bplus"; plan: "lifetime" | "monthly" | "annual" },
  ent: DiscordEntitlement,
  now: number,
): string | null {
  if (ent.ends_at) return ent.ends_at;
  if (grant.plan === "lifetime") return null;
  const days = grant.plan === "annual" ? 370 : 35;
  return new Date(now + days * 24 * 60 * 60 * 1000).toISOString();
}

export type ReconcileDb = {
  cancelDiscordPlan: (
    userId: string,
    plan: string,
    nowIso: string,
    discordId?: string,
  ) => Promise<void>;
  /** Cross-account admin-revocation tombstones for one entitlement
   *  (#35): revoked_at stamps, oldest first. */
  findRevokedEntitlement: (
    entitlementRef: string,
  ) => Promise<Array<{ revoked_at: string | null }>>;
  /** Live binding check for link-derived targets (#37). */
  bindingHeld?: (userId: string, discordId: string) => Promise<boolean>;
  findHolders: (
    entitlementRef: string,
    excludeUserId: string,
  ) => Promise<Array<{ id: string; user_id: string }>>;
  listUserPlanRows: (
    userId: string,
    plan: string,
  ) => Promise<SubscriptionRow[]>;
  updateSubscription: (
    id: string,
    patch: Record<string, unknown>,
  ) => Promise<boolean>;
  insertSubscription: (row: Record<string, unknown>) => Promise<boolean>;
  listTargets: () => Promise<ReconcileTarget[]>;
};

export const supabaseReconcileDb: ReconcileDb = {
  async cancelDiscordPlan(userId, plan, nowIso, discordId) {
    // Scoped to the Discord id whose entitlement died (#34): a dead
    // entitlement on the old linked id must not cancel a live grant
    // the same plan now holds through the new linked id.
    let query = supabaseAdmin
      .from("subscriptions")
      .update({
        status: "cancelled",
        cancelled_at: nowIso,
        cancel_at_period_end: false,
      })
      .eq("user_id", userId)
      .eq("plan", plan as "lifetime" | "monthly" | "annual")
      .eq("source", "discord")
      .eq("status", "active");
    if (discordId) query = query.eq("discord_user_id", discordId);
    await query;
  },
  async findRevokedEntitlement(entitlementRef) {
    // Tombstone table first: it survives unlink, relink and account
    // deletion (#35). Until its migration lands the query errors and
    // the subscriptions scan below still catches cross-account
    // revocations whose row still exists.
    const tomb = await supabaseAdmin
      .from("discord_entitlement_revocations" as never)
      .select("revoked_at")
      .eq("entitlement_ref", entitlementRef);
    if (!tomb.error && tomb.data) {
      return tomb.data as Array<{ revoked_at: string | null }>;
    }
    const { data } = await supabaseAdmin
      .from("subscriptions")
      .select("revoked_at")
      .eq("source", "discord")
      .eq("price_id", entitlementRef)
      .not("revoked_at", "is", null);
    return (data ?? []) as Array<{ revoked_at: string | null }>;
  },
  async bindingHeld(userId, discordId) {
    const { data } = await supabaseAdmin
      .from("discord_links")
      .select("bimyah_user_id")
      .eq("discord_user_id", discordId)
      .maybeSingle();
    if (data?.bimyah_user_id) return data.bimyah_user_id === userId;
    // Metadata-only binding (no link row yet): the app_metadata
    // stamp on this account is the binding of record.
    const { data: authUser, error } =
      await supabaseAdmin.auth.admin.getUserById(userId);
    if (error || !authUser.user) return false;
    const meta = (
      authUser.user.app_metadata as unknown as { discord_id?: string } | null
    )?.discord_id;
    return meta === discordId;
  },
  async findHolders(entitlementRef, excludeUserId) {
    const { data } = await supabaseAdmin
      .from("subscriptions")
      .select("id, user_id")
      .eq("source", "discord")
      .eq("price_id", entitlementRef)
      .eq("status", "active")
      .neq("user_id", excludeUserId);
    return data ?? [];
  },
  async listUserPlanRows(userId, plan) {
    const { data } = await supabaseAdmin
      .from("subscriptions")
      .select(
        "id, user_id, status, source, current_period_end, cancelled_at, updated_at, price_id, discord_user_id, revoked_at",
      )
      .eq("user_id", userId)
      .eq("plan", plan as "lifetime" | "monthly" | "annual");
    return (data ?? []) as SubscriptionRow[];
  },
  async updateSubscription(id, patch) {
    const { error } = await supabaseAdmin
      .from("subscriptions")
      .update(
        patch as Database["public"]["Tables"]["subscriptions"]["Update"],
      )
      .eq("id", id);
    return !error;
  },
  async insertSubscription(row) {
    const { error } = await supabaseAdmin
      .from("subscriptions")
      .insert(
        row as Database["public"]["Tables"]["subscriptions"]["Insert"],
      );
    return !error;
  },
  async listTargets() {
    // Ordered, pair-keyed (#34/#165): every live link plus every
    // discord id stamped on an active discord-source row, even when
    // the account has since relinked to a different Discord id.
    const { data: links } = await supabaseAdmin
      .from("discord_links")
      .select("bimyah_user_id, discord_user_id")
      .order("bimyah_user_id", { ascending: true })
      .limit(1000);
    const { data: subs } = await supabaseAdmin
      .from("subscriptions")
      .select("user_id, discord_user_id")
      .eq("source", "discord")
      .eq("status", "active")
      .not("discord_user_id", "is", null)
      .order("user_id", { ascending: true })
      .limit(1000);
    return mergeReconcileTargets(
      (links ?? [])
        .filter((l) => l.bimyah_user_id && l.discord_user_id)
        .map((l) => ({
          userId: l.bimyah_user_id as string,
          discordId: String(l.discord_user_id),
        })),
      (subs ?? [])
        .filter((sub) => sub.user_id && sub.discord_user_id)
        .map((sub) => ({
          userId: sub.user_id as string,
          discordId: String(sub.discord_user_id),
        })),
    );
  },
};

export async function fetchDiscordEntitlements(
  discordId: string,
): Promise<DiscordEntitlement[] | null> {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const appId = process.env.DISCORD_CLIENT_ID;
  if (!botToken || !appId) return null;
  try {
    // exclude_ended=false so deleted/refunded/ended entitlements are
    // visible for reconciliation; with exclude_ended=true they
    // simply vanish and the granted row lives forever.
    const res = await fetch(
      `${DISCORD_API}/applications/${encodeURIComponent(appId)}/entitlements?user_id=${encodeURIComponent(discordId)}&limit=100&exclude_ended=false`,
      { headers: { authorization: `Bot ${botToken}` } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as DiscordEntitlement[]) : null;
  } catch {
    return null;
  }
}

export type ReconcileUserResult = {
  granted: string[];
  cancelledPlans: string[];
  heldByOther: string[];
  skipped: boolean;
};

/** Reconcile one player's Discord entitlements. Pure of transport:
 *  the Discord answer and the database are injected so fixture
 *  tests exercise the exact production decisions. */
export async function reconcileDiscordEntitlementsForUser(args: {
  userId: string;
  discordId: string;
  entitlements: DiscordEntitlement[] | null;
  skuMap: Record<string, SkuGrant>;
  db: ReconcileDb;
  now?: number;
  /** Re-checked immediately before any write (#37): the Discord
   *  fetch is a network round trip, and a binding that moved during
   *  it must not grant or cancel on the previously linked account. */
  verifyBinding?: () => Promise<boolean>;
}): Promise<ReconcileUserResult> {
  const { userId, discordId, entitlements, skuMap, db } = args;
  const now = args.now ?? Date.now();
  const result: ReconcileUserResult = {
    granted: [],
    cancelledPlans: [],
    heldByOther: [],
    skipped: false,
  };
  if (entitlements === null) {
    // Unverified data changes nothing.
    result.skipped = true;
    return result;
  }

  const bindingOk = async (): Promise<boolean> =>
    !args.verifyBinding || (await args.verifyBinding());

  const { livePlans, deadPlans } = classifyEntitlements(
    entitlements,
    skuMap,
    now,
  );
  for (const plan of deadPlans) {
    if (livePlans.has(plan)) continue;
    if (!(await bindingOk())) {
      result.skipped = true;
      return result;
    }
    await db.cancelDiscordPlan(
      userId,
      plan,
      new Date(now).toISOString(),
      discordId,
    );
    result.cancelledPlans.push(plan);
  }

  for (const ent of entitlements) {
    if (ent.deleted) continue;
    if (ent.ends_at && Date.parse(ent.ends_at) <= now) continue;
    const grant = skuMap[String(ent.sku_id)];
    if (!grant) continue;

    if (grant.kind === "bimbucks") {
      // Consumable SKUs are a future launch; acknowledged so
      // nothing is silently dropped.
      result.granted.push(`bimbucks:${grant.amount}:pending-launch`);
      continue;
    }

    const entitlementRef = `discord_ent:${ent.id}`;
    const holders = await db.findHolders(entitlementRef, userId);
    if (holders.length > 0) {
      result.heldByOther.push(grant.plan);
      result.granted.push(`bplus:${grant.plan}:held-by-other-account`);
      continue;
    }

    const periodEnd = periodEndFor(grant, ent, now);
    const all = await db.listUserPlanRows(userId, grant.plan);

    const entStart = ent.starts_at ? Date.parse(ent.starts_at) : null;
    // Admin revocation is keyed to the entitlement, not the account
    // (#35): moving the Discord link to an alt (or deleting the
    // revoked account) must not re-grant the same entitlement. Only
    // an entitlement that started after the revocation passes.
    const tombstones = await db.findRevokedEntitlement(entitlementRef);
    const tombstoned = tombstones.some((t) => {
      const revokedAt = Date.parse(t.revoked_at ?? "");
      if (Number.isNaN(revokedAt)) return true;
      return entStart === null || Number.isNaN(entStart) || revokedAt >= entStart;
    });
    if (tombstoned) continue;
    const revoked = all.some((r) => {
      if (r.source !== "discord" || r.status !== "cancelled") return false;
      const cancelledAt = Date.parse(r.cancelled_at ?? r.updated_at ?? "");
      if (Number.isNaN(cancelledAt)) return true;
      return entStart === null || Number.isNaN(entStart) || cancelledAt >= entStart;
    });
    if (revoked) continue;

    const discordActive = all.find(
      (r) => r.source === "discord" && r.status === "active",
    );
    if (discordActive) {
      const endMs = discordActive.current_period_end
        ? Date.parse(discordActive.current_period_end)
        : null;
      const patch: Record<string, unknown> = {};
      if (discordActive.price_id !== entitlementRef) {
        patch.price_id = entitlementRef;
      }
      if (discordActive.discord_user_id !== discordId) {
        patch.discord_user_id = discordId;
      }
      if (periodEnd !== null) {
        const periodEndMs = Date.parse(periodEnd);
        if (
          endMs === null ||
          Number.isNaN(endMs) ||
          periodEndMs > endMs ||
          (ent.ends_at && periodEndMs !== endMs)
        ) {
          patch.current_period_end = periodEnd;
        }
      }
      if (Object.keys(patch).length === 0) {
        result.granted.push(`bplus:${grant.plan}`);
      } else if (!(await bindingOk())) {
        result.skipped = true;
        return result;
      } else if (await db.updateSubscription(discordActive.id, patch)) {
        result.granted.push(`bplus:${grant.plan}`);
      }
      continue;
    }

    if (!(await bindingOk())) {
      result.skipped = true;
      return result;
    }
    const inserted = await db.insertSubscription({
      user_id: userId,
      plan: grant.plan,
      status: "active",
      source: "discord",
      environment: "live",
      price_id: entitlementRef,
      discord_user_id: discordId,
      current_period_end: periodEnd,
    });
    if (inserted) {
      result.granted.push(`bplus:${grant.plan}`);
    } else {
      // Unique active-entitlement index (#166): a concurrent sync on
      // another account won the insert between our holder check and
      // ours. Report held-by-other instead of silently dropping.
      const winners = await db.findHolders(entitlementRef, userId);
      if (winners.length > 0) {
        result.heldByOther.push(grant.plan);
        result.granted.push(`bplus:${grant.plan}:held-by-other-account`);
      }
    }
  }

  return result;
}

export type ReconcileAllSummary = {
  configured: boolean;
  checked: number;
  granted: number;
  cancelledPlans: number;
  heldByOther: number;
  skipped: number;
};

/** Periodic job body: every linked player plus every active
 *  discord-source holder, capped per run. Sequential on purpose;
 *  this runs daily and Discord rate limits reward patience. */
export async function reconcileAllDiscordEntitlements(args?: {
  db?: ReconcileDb;
  fetchEntitlements?: (
    discordId: string,
  ) => Promise<DiscordEntitlement[] | null>;
  skuMap?: Record<string, SkuGrant>;
  configured?: boolean;
  limit?: number;
}): Promise<ReconcileAllSummary> {
  const db = args?.db ?? supabaseReconcileDb;
  const skuMap = args?.skuMap ?? getSkuMap();
  const configured = args?.configured ?? discordEntitlementsConfigured();
  const summary: ReconcileAllSummary = {
    configured,
    checked: 0,
    granted: 0,
    cancelledPlans: 0,
    heldByOther: 0,
    skipped: 0,
  };
  if (!configured) {
    // Discord Premium Apps env is not set in the Worker yet. The
    // job is live and scheduled, and changes nothing until it is.
    return summary;
  }
  const fetchEntitlements =
    args?.fetchEntitlements ?? fetchDiscordEntitlements;
  // Rotating window (#165): targets are stably ordered, and each
  // daily run starts one batch further along, so a tail beyond the
  // per-run cap is reconciled within a few days instead of never.
  const allTargets = await db.listTargets();
  const limit = args?.limit ?? 200;
  let targets = allTargets;
  if (allTargets.length > limit) {
    const day = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    const start = (day * limit) % allTargets.length;
    targets = [...allTargets.slice(start), ...allTargets.slice(0, start)].slice(
      0,
      limit,
    );
  }
  for (const target of targets) {
    if (!/^[0-9]{5,20}$/.test(target.discordId)) {
      summary.skipped++;
      continue;
    }
    const entitlements = await fetchEntitlements(target.discordId);
    const result = await reconcileDiscordEntitlementsForUser({
      userId: target.userId,
      discordId: target.discordId,
      entitlements,
      skuMap,
      db,
      verifyBinding:
        target.viaLink && db.bindingHeld
          ? () => db.bindingHeld!(target.userId, target.discordId)
          : undefined,
    });
    if (result.skipped) {
      summary.skipped++;
      continue;
    }
    summary.checked++;
    summary.granted += result.granted.filter((g) =>
      g.startsWith("bplus:"),
    ).length;
    summary.cancelledPlans += result.cancelledPlans.length;
    summary.heldByOther += result.heldByOther.length;
  }
  return summary;
}
