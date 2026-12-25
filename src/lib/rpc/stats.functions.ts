import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { computeStats, type MyStats } from "@/lib/statsData.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

export type { MyStats, StatBucket } from "@/lib/statsData.server";

/* Stats page data (Ronya 2026-11-09): the aggregation itself lives in
   lib/statsData.server.ts (computeStats) so the Leaderboards can rank
   every player on the exact same numbers. */

/* Short per-user cache: computeStats is a multi-query aggregation
   and the public variant is unauthenticated, so repeat calls within
   a minute serve the same snapshot instead of recomputing (L97).
   Concurrent misses for one user share a single computation, and
   eviction drops the oldest entries instead of clearing the whole
   map, so fabricated ids cannot flush legitimate entries (audit
   2026-12-18 #106/#112). */
const statsCache = new Map<string, { at: number; value: MyStats }>();
const statsInFlight = new Map<string, Promise<MyStats>>();
const STATS_CACHE_MAX = 500;

async function cachedStats(userId: string): Promise<MyStats> {
  const hit = statsCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) {
    // Refresh recency for LRU eviction.
    statsCache.delete(userId);
    statsCache.set(userId, hit);
    return hit.value;
  }
  const pending = statsInFlight.get(userId);
  if (pending) return pending;
  const promise = computeStats(userId)
    .then((value) => {
      statsCache.delete(userId);
      while (statsCache.size >= STATS_CACHE_MAX) {
        const oldest = statsCache.keys().next().value;
        if (oldest === undefined) break;
        statsCache.delete(oldest);
      }
      statsCache.set(userId, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      statsInFlight.delete(userId);
    });
  statsInFlight.set(userId, promise);
  return promise;
}

export const getMyStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => cachedStats(context.userId));

/* Public profile view (Ronya 2026-11-09): the same stats are
   viewable on a player's public profile, so this mirrors
   getPublicProfile: no auth middleware (guests can view), and it
   only ever reads the whitelisted stat aggregates for the given
   user. Unauthenticated, so it is IP rate-limited and refuses to
   aggregate for ids with no profile (audit 2026-12-18 #106). */
const publicStatsSchema = z.object({ userId: z.string().uuid() });

export const getPublicStats = createServerFn({ method: "POST" })
  .inputValidator((d) => publicStatsSchema.parse(d))
  .handler(async ({ data }) => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const headers = getRequest()?.headers;
    const ip =
      headers?.get("cf-connecting-ip") ??
      headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";
    if (!(await checkRateLimit(`public-stats:${ip}`, 60, 60))) {
      throw new Error("Too many requests. Try again in a bit.");
    }
    const cached = statsCache.get(data.userId);
    if (!cached || Date.now() - cached.at >= 60_000) {
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("id", data.userId)
        .maybeSingle();
      if (!profile) throw new Error("Player not found");
    }
    return cachedStats(data.userId);
  });
