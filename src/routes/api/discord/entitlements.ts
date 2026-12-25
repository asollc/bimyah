// POST /api/discord/entitlements
// Syncs a player's Discord Premium Apps entitlements into Bimyah's own
// subscriptions table, so B+ status works identically whether it was bought
// on the website (Stripe/PayPal) or inside the Discord Activity (Discord SKU).
// Discord policy requires paid features offered in the Activity to be
// purchasable through Discord's Premium Apps products, so in-Activity
// purchases use startPurchase() + this sync; the website checkout is untouched.
//
// The reconciliation decisions live in
// src/lib/server/discordEntitlements.server.ts, shared with the daily
// periodic job (audit decision 17) so both paths behave identically.
//
// SKU mapping is configured via the DISCORD_SKU_MAP env var (JSON):
//   { "<sku_id>": { "kind": "bplus", "plan": "lifetime" } }
// kind=bplus, plan=lifetime|monthly|annual. Consumable SKUs (bimbucks packs)
// can be added later as { "kind": "bimbucks", "amount": 1000 }.
import { createClient } from "@supabase/supabase-js";
import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";
import {
  fetchDiscordEntitlements,
  getSkuMap,
  reconcileDiscordEntitlementsForUser,
  supabaseReconcileDb,
} from "@/lib/server/discordEntitlements.server";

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

        // Per-user sync cap (#119): every call spends shared bot-token
        // Discord quota and writes, so looping must not be free.
        if (!(await checkRateLimit(`discord-ent-sync:${userId}`, 3, 60))) {
          return Response.json({ error: "Too many syncs" }, { status: 429 });
        }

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
        // client SDK event is only a trigger, never trusted on its own)
        // and reconcile. A failed lookup grants and revokes nothing.
        const entitlements = await fetchDiscordEntitlements(discordId);
        if (entitlements === null) {
          return Response.json({ error: "Discord lookup failed" }, { status: 502 });
        }
        const skuMap = getSkuMap();
        const result = await reconcileDiscordEntitlementsForUser({
          userId,
          discordId,
          entitlements,
          skuMap,
          db: supabaseReconcileDb,
          // Binding recheck after the Discord fetch (#37): a link
          // that moved mid-sync must not grant on this account.
          verifyBinding: () =>
            supabaseReconcileDb.bindingHeld!(userId, discordId),
        });
        // Relinked accounts (#34): also reconcile every other Discord
        // id stamped on an active discord-source row, so a refund on
        // the old id cancels its grant instead of living forever.
        try {
          const { data: stamped } = await supabaseAdmin
            .from("subscriptions")
            .select("discord_user_id")
            .eq("user_id", userId)
            .eq("source", "discord")
            .eq("status", "active")
            .not("discord_user_id", "is", null);
          const oldIds = [
            ...new Set(
              (stamped ?? [])
                .map((r) => String(r.discord_user_id))
                .filter((id) => id !== discordId && /^[0-9]{5,20}$/.test(id)),
            ),
          ];
          for (const oldId of oldIds) {
            const oldEntitlements = await fetchDiscordEntitlements(oldId);
            if (oldEntitlements === null) continue;
            await reconcileDiscordEntitlementsForUser({
              userId,
              discordId: oldId,
              entitlements: oldEntitlements,
              skuMap,
              db: supabaseReconcileDb,
            });
          }
        } catch {
          /* stamped-id reconciliation is best-effort here; the daily
             job covers the same pairs */
        }
        return Response.json({ granted: result.granted });
      },
    },
  },
});
