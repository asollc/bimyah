// POST /api/discord/entitlements
// Syncs a player's Discord Premium Apps entitlements into Bimyah's own
// subscriptions table, so B+ status works identically whether it was bought
// on the website (Stripe/PayPal) or inside the Discord Activity (Discord SKU).
// Discord policy requires paid features offered in the Activity to be
// purchasable through Discord's Premium Apps products, so in-Activity
// purchases use startPurchase() + this sync; the website checkout is untouched.
//
// SKU mapping is configured via the DISCORD_SKU_MAP env var (JSON):
//   { "<sku_id>": { "kind": "bplus", "plan": "lifetime" } }
// kind=bplus, plan=lifetime|monthly|annual. Consumable SKUs (bimbucks packs)
// can be added later as { "kind": "bimbucks", "amount": 1000 }.
import { createClient } from "@supabase/supabase-js";
import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

const DISCORD_API = "https://discord.com/api/v10";

type SkuGrant =
  | { kind: "bplus"; plan: "lifetime" | "monthly" | "annual" }
  | { kind: "bimbucks"; amount: number };

function getSkuMap(): Record<string, SkuGrant> {
  try {
    const raw = process.env.DISCORD_SKU_MAP ?? "{}";
    return JSON.parse(raw) as Record<string, SkuGrant>;
  } catch {
    return {};
  }
}

export const Route = createFileRoute("/api/discord/entitlements")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const botToken = process.env.DISCORD_BOT_TOKEN;
        const appId = process.env.DISCORD_CLIENT_ID;
        const supabaseUrl = process.env.SUPABASE_URL;
        const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!botToken || !appId || !supabaseUrl || !publishableKey) {
          return Response.json({ error: "Server configuration error" }, { status: 500 });
        }

        // 1. Authenticate the caller via their Supabase JWT.
        const authHeader = request.headers.get("authorization");
        const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
        if (!token) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const supabase = createClient(supabaseUrl, publishableKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: claimsData, error: claimsErr } = await supabase.auth.getClaims(token);
        const userId = claimsData?.claims?.sub as string | undefined;
        if (claimsErr || !userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

        // 2. Resolve the player's Discord id from the verified binding:
        // discord_links first, then app_metadata (both server-written
        // only). Never user_metadata, which the account holder can edit
        // to claim another Discord user's purchases (audit finding 19).
        let discordId: string | undefined;
        const { data: link } = await supabaseAdmin
          .from("discord_links")
          .select("discord_user_id")
          .eq("bimyah_user_id", userId)
          .maybeSingle();
        if (link?.discord_user_id) discordId = String(link.discord_user_id);
        if (!discordId) {
          const { data: authUser, error: userErr } =
            await supabaseAdmin.auth.admin.getUserById(userId);
          if (userErr) {
            return Response.json({ error: "Discord account not linked" }, { status: 400 });
          }
          discordId = (
            authUser?.user?.app_metadata as unknown as { discord_id?: string } | null
          )?.discord_id as string | undefined;
        }
        if (!discordId || !/^[0-9]{5,20}$/.test(discordId)) {
          return Response.json({ error: "Discord account not linked" }, { status: 400 });
        }

        // 3. Pull entitlements from Discord (server-side, bot token; the
        // client SDK event is only a trigger, never trusted on its own).
        // exclude_ended=false so deleted/refunded/ended entitlements are
        // visible for reconciliation (#27): with exclude_ended=true they
        // simply vanished and the granted row lived forever.
        type DiscordEntitlement = {
          id: string;
          sku_id: string;
          deleted?: boolean;
          starts_at?: string | null;
          ends_at?: string | null;
        };
        let entitlements: DiscordEntitlement[];
        try {
          const entRes = await fetch(
            `${DISCORD_API}/applications/${encodeURIComponent(appId)}/entitlements?user_id=${encodeURIComponent(discordId)}&limit=100&exclude_ended=false`,
            { headers: { authorization: `Bot ${botToken}` } },
          );
          if (!entRes.ok) return Response.json({ error: "Discord lookup failed" }, { status: 502 });
          entitlements = (await entRes.json()) as DiscordEntitlement[];
        } catch {
          return Response.json({ error: "Discord lookup failed" }, { status: 502 });
        }

        const skuMap = getSkuMap();
        const granted: string[] = [];
        const now = Date.now();

        // Classify mapped B+ entitlements live vs dead (#27). A plan
        // with a dead entitlement (deleted/refunded/ended) and no live
        // one reconciles below: its discord-source row is cancelled
        // instead of granting B+ forever. Absence alone never cancels:
        // a truncated or glitched Discord response must not strip a
        // paying member, and the M14 revoked-block would then also
        // block re-granting.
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
        for (const plan of deadPlans) {
          if (livePlans.has(plan)) continue;
          await supabaseAdmin
            .from("subscriptions")
            .update({
              status: "cancelled",
              cancelled_at: new Date(now).toISOString(),
              cancel_at_period_end: false,
            })
            .eq("user_id", userId)
            .eq("plan", plan as "lifetime" | "monthly" | "annual")
            .eq("source", "discord")
            .eq("status", "active");
        }

        for (const ent of entitlements) {
          if (ent.deleted) continue;
          // Ended entitlements grant nothing (audit M36).
          if (ent.ends_at && Date.parse(ent.ends_at) <= now) continue;
          const grant = skuMap[String(ent.sku_id)];
          if (!grant) continue;

          if (grant.kind === "bplus") {
            // One entitlement, one Bimyah account (#28). There is no
            // discord_entitlement_id column yet (flagged for the SQL
            // batch: add it with a unique index); until then the
            // entitlement id is bound in price_id, which discord-source
            // rows otherwise leave null. An active row on another
            // account holding this entitlement blocks the sync, so
            // unlink/relink cannot mint B+ on alt after alt. First
            // holder keeps it; transfer is a product call for Ronya.
            const entitlementRef = `discord_ent:${ent.id}`;
            const { data: holders } = await supabaseAdmin
              .from("subscriptions")
              .select("id, user_id")
              .eq("source", "discord")
              .eq("price_id", entitlementRef)
              .eq("status", "active")
              .neq("user_id", userId);
            if ((holders ?? []).length > 0) {
              granted.push(`bplus:${grant.plan}:held-by-other-account`);
              continue;
            }

            // A monthly/annual entitlement with no ends_at must not
            // become permanent (#27): cap the stored period end at one
            // period from now; each sync refreshes it while Discord
            // still reports the entitlement live. Lifetime keeps
            // ends_at when Discord sends one (refunded/lapsed grants),
            // null only for a true lifetime.
            const periodEnd =
              ent.ends_at ??
              (grant.plan === "lifetime"
                ? null
                : new Date(
                    now + (grant.plan === "annual" ? 370 : 35) * 24 * 60 * 60 * 1000,
                  ).toISOString());

            const { data: rows } = await supabaseAdmin
              .from("subscriptions")
              .select(
                "id, status, source, current_period_end, cancelled_at, updated_at, price_id",
              )
              .eq("user_id", userId)
              .eq("plan", grant.plan);
            const all = rows ?? [];

            // Admin-revoked Discord grants stay revoked (audit M14): a
            // cancelled discord-source row whose cancellation is at or
            // after this entitlement started blocks re-granting from the
            // same entitlement. A genuinely new purchase starts after
            // the cancellation and is allowed through.
            const entStart = ent.starts_at ? Date.parse(ent.starts_at) : null;
            const revoked = all.some((r) => {
              if (r.source !== "discord" || r.status !== "cancelled") return false;
              const cancelledAt = Date.parse(r.cancelled_at ?? r.updated_at ?? "");
              if (Number.isNaN(cancelledAt)) return true;
              return entStart === null || Number.isNaN(entStart) || cancelledAt >= entStart;
            });
            if (revoked) continue;

            // Already current via a discord row: stamp the entitlement
            // binding onto legacy rows that predate it, refresh a
            // capped period end, and stop. Lifetime rows with a stored
            // period end honour it here (#27); the shared entitlement
            // check still treats lifetime as never-expiring, flagged
            // for its owner batch.
            const discordActive = all.find(
              (r) => r.source === "discord" && r.status === "active",
            );
            if (discordActive) {
              const endMs = discordActive.current_period_end
                ? Date.parse(discordActive.current_period_end)
                : null;
              const patch: { price_id?: string; current_period_end?: string | null } = {};
              if (discordActive.price_id !== entitlementRef) {
                patch.price_id = entitlementRef;
              }
              if (endMs === null || endMs <= now) {
                patch.current_period_end = periodEnd;
              }
              if (Object.keys(patch).length > 0) {
                const { error: updErr } = await supabaseAdmin
                  .from("subscriptions")
                  .update(patch)
                  .eq("id", discordActive.id);
                if (!updErr) granted.push(`bplus:${grant.plan}`);
              }
              continue;
            }

            const { error: insErr } = await supabaseAdmin.from("subscriptions").insert({
              user_id: userId,
              plan: grant.plan,
              status: "active",
              source: "discord",
              environment: "live",
              price_id: entitlementRef,
              current_period_end: periodEnd,
            });
            if (!insErr) granted.push(`bplus:${grant.plan}`);
          } else if (grant.kind === "bimbucks") {
            // NOTE: consumable SKUs (bimbucks packs) are a future launch. The
            // grant table + credit RPC land with that launch; until then the
            // entitlement is acknowledged here so nothing is silently dropped.
            granted.push(`bimbucks:${grant.amount}:pending-launch`);
          }
        }

        return Response.json({ granted });
      },
    },
  },
});
