// POST /api/discord/reconcile-entitlements
// Periodic Discord entitlement reconciliation (audit decision 17,
// 2026-12-24). Driven daily by pg_cron through
// public.request_discord_entitlement_reconciliation(), the existing
// Bimyah scheduling infrastructure. Cadence is the trigger and no
// judgment is needed per run, so this is a deterministic job, not
// an agent cron.
//
// Auth: the shared secret in the x-reconcile-secret header must
// match the Worker secret ENTITLEMENT_RECONCILE_SECRET. The same
// value lives in Supabase Vault for the cron function. Neither
// value is in the repo.
//
// If Discord Premium Apps env (DISCORD_BOT_TOKEN, DISCORD_SKU_MAP)
// is not configured in the Worker, the job reports
// configured: false and changes nothing.
import { createFileRoute } from "@tanstack/react-router";
import { reconcileAllDiscordEntitlements } from "@/lib/server/discordEntitlements.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

function secretMatches(provided: string | null, expected: string): boolean {
  if (!provided || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export const Route = createFileRoute("/api/discord/reconcile-entitlements")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const expected = process.env.ENTITLEMENT_RECONCILE_SECRET;
        // Minimum length (#176): a short configured secret is a
        // configuration error, not a guessable password. Rotating to
        // a 32+ character secret in the Worker and Vault is required
        // before this job can run again.
        if (!expected || expected.length < 32) {
          return Response.json(
            { error: "Server configuration error" },
            { status: 500 },
          );
        }
        // Failed-guess throttle (#176): the daily cron calls once, so
        // a tight per-IP cap costs nothing legitimate. Keyed only on
        // cf-connecting-ip, never a caller-supplied forwarded header.
        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        if (!(await checkRateLimit(`discord-reconcile:${ip}`, 20, 3600))) {
          return Response.json({ error: "Too many requests" }, { status: 429 });
        }
        if (!secretMatches(request.headers.get("x-reconcile-secret"), expected)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const summary = await reconcileAllDiscordEntitlements();
        return Response.json(summary);
      },
    },
  },
});
