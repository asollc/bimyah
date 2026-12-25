import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { computeLeaderboards, type LeaderboardsData } from "@/lib/leaderboardData.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

export type { LeaderboardRow, LeaderboardsData } from "@/lib/leaderboardData.server";

/* Leaderboards (Ronya 2026-11-19): top 10 per board, shown in the
   profile's icon row next to Challenges and Stats. The aggregation
   itself lives in lib/leaderboardData.server.ts (bulk fetches, the
   Stats merge math replayed in memory) so a board load is a handful
   of database calls, not one Stats computation per player. */
/* The boards are identical for every caller and expensive to
   aggregate, so one snapshot serves everyone for a minute (L85). */
let boardsCache: { at: number; value: LeaderboardsData } | null = null;
// In-flight coalescing (audit 2026-12-18 #82/#101): concurrent
// misses share one aggregation instead of each re-running it.
let boardsInFlight: Promise<LeaderboardsData> | null = null;

export const getLeaderboards = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    if (boardsCache && Date.now() - boardsCache.at < 60_000) {
      return boardsCache.value;
    }
    if (!boardsInFlight) {
      // Assign the in-flight promise synchronously, before any
      // await (audit 2026-12-25 #107): the rate-limit await used
      // to sit between the null check and the assignment, so
      // every concurrent caller started its own aggregation.
      // Only the caller that starts a computation spends rate
      // budget; joiners ride the same promise. A rate-limited
      // starter with a stale snapshot gets the stale snapshot.
      const starterId = context.userId;
      const promise = (async (): Promise<LeaderboardsData> => {
        if (!(await checkRateLimit(`leaderboards:${starterId}`, 10, 60))) {
          if (boardsCache) return boardsCache.value;
          throw new Error("Too many leaderboard requests. Try again in a bit.");
        }
        const value = await computeLeaderboards();
        boardsCache = { at: Date.now(), value };
        return value;
      })();
      boardsInFlight = promise;
      void promise
        .catch(() => {})
        .finally(() => {
          if (boardsInFlight === promise) boardsInFlight = null;
        });
    }
    return boardsInFlight;
  });
