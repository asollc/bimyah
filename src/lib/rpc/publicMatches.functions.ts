import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { currentEntitlement } from "@/lib/server/entitlement.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

const ACTIVITY_TTL_MINUTES = 5;

const createSchema = z.object({
  game_id: z.string().regex(/^[0-9]{4}$/),
  // Accepted for compatibility with older cached clients and
  // ignored: the listing name comes from the caller's profile
  // (audit 2026-12-18 #102).
  host_name: z.string().min(1).max(32).optional(),
  mode: z.enum(["standard", "tournament", "training"]),
  max_seats: z.number().int().min(2).max(8),
  seats_taken: z.number().int().min(0).max(8).optional(),
});

/* Per-host serialization for createPublicMatch (audit 2026-12-18
   #52): the one-listing-per-host rule was a delete-then-upsert race.
   Calls for one host now queue behind each other in this process;
   the durable fix is a partial unique index on
   public_matches(host_id) in a migration, which also covers
   multiple worker instances. */
const createChains = new Map<string, Promise<unknown>>();
function serializeForHost<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
  const prior = createChains.get(hostId) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  createChains.set(
    hostId,
    run.catch(() => {}),
  );
  return run;
}

export const createPublicMatch = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => createSchema.parse(input))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    return serializeForHost(userId, async () => {
      // Audit L101: 5-8 seat rooms are a Bimyah!+ perk. The seat picker
      // locks them in the UI; enforce the same rule server-side so a
      // modified client cannot list an oversized room.
      if (data.max_seats > 4) {
        const { data: subs } = await supabaseAdmin
          .from("subscriptions")
          .select("id, plan, status, current_period_end")
          .eq("user_id", userId)
          .eq("status", "active");
        if (!currentEntitlement(subs)) {
          throw new Response("Bimyah!+ is required to host 5-8 player rooms", {
            status: 403,
          });
        }
      }
      // Proof of hosting (audit 2026-12-18 #26): only the host of a
      // live room with this code may publish it. Without this, anyone
      // who knew a private room's code could list it publicly and
      // the real host could not remove the listing.
      const { data: room, error: roomErr } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
        .from("game_rooms")
        .select("code, host_uid, expires_at")
        .eq("code", data.game_id)
        .maybeSingle();
      if (
        roomErr ||
        !room ||
        room.host_uid !== userId ||
        new Date(room.expires_at).getTime() <= Date.now()
      ) {
        throw new Response("Only the host of a live room can list it publicly", {
          status: 403,
        });
      }
      // Host name from the caller's own profile, never the request
      // body (audit 2026-12-18 #102 impersonation).
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("display_name")
        .eq("id", userId)
        .maybeSingle();
      const hostName =
        (profile as { display_name?: string } | null)?.display_name ?? "Host";
      const row = {
        game_id: data.game_id,
        host_id: userId,
        host_name: hostName,
        mode: data.mode,
        max_seats: data.max_seats,
        seats_taken: data.seats_taken ?? 1,
        status: "lobby",
        last_activity_at: new Date().toISOString(),
      };
      // Atomic claim (audit 2026-12-18 #102): insert-if-absent first;
      // on conflict, a conditional update that only lands on rows
      // already ours or past the activity TTL. A live listing owned
      // by another host matches zero rows and the claim fails,
      // instead of the old check-then-upsert overwrite race.
      const { error: insertErr } = await supabaseAdmin
        .from("public_matches")
        .insert(row);
      if (insertErr) {
        if ((insertErr as { code?: string }).code !== "23505") {
          throw new Response(insertErr.message, { status: 500 });
        }
        const cutoff = new Date(
          Date.now() - ACTIVITY_TTL_MINUTES * 60 * 1000,
        ).toISOString();
        const { data: claimed, error: claimErr } = await supabaseAdmin
          .from("public_matches")
          .update(row)
          .eq("game_id", data.game_id)
          .or(`host_id.eq.${userId},last_activity_at.lt.${cutoff}`)
          .select("game_id");
        if (claimErr) throw new Response(claimErr.message, { status: 500 });
        if (!claimed || claimed.length === 0) {
          throw new Response("That game code already has a live listing", {
            status: 409,
          });
        }
      }
      // One listing per host: drop this host's other listings only
      // after the new claim lands, so a failed claim keeps the old
      // listing intact.
      await supabaseAdmin
        .from("public_matches")
        .delete()
        .eq("host_id", userId)
        .neq("game_id", data.game_id);
      return { ok: true };
    });
  });

export const updatePublicMatch = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        game_id: z.string().min(1).max(16),
        seats_taken: z.number().int().min(1).max(8),
        status: z.enum(["lobby", "playing"]).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { userId } = context;
    await supabaseAdmin
      .from("public_matches")
      .update({
        seats_taken: data.seats_taken,
        ...(data.status ? { status: data.status } : {}),
        last_activity_at: new Date().toISOString(),
      })
      .eq("game_id", data.game_id)
      .eq("host_id", userId);
    return { ok: true };
  });

// Activity heartbeat for a public listing. Called periodically by EVERY
// participant in the room (host, players, spectators, including guests, so
// no auth middleware). A room can outlive its original host, so activity
// from anyone keeps the listing up. No row matches for private games, which
// makes this a safe no-op there.
export const touchPublicMatch = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z.object({ game_id: z.string().min(1).max(16) }).parse(input),
  )
  .handler(async ({ data }) => {
    // Guests heartbeat too, so this stays unauthenticated; bound it
    // instead (audit 2026-12-18 #103): an IP cap plus a conditional
    // write that only lands when the last activity is at least 20s
    // old, so touches cannot amplify into unbounded writes. Fully
    // stopping a stranger from keeping a dead listing alive needs a
    // participant token issued at room join (product/SQL decision).
    const { getRequest } = await import("@tanstack/react-start/server");
    const headers = getRequest()?.headers;
    const ip =
      headers?.get("cf-connecting-ip") ??
      headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";
    if (!(await checkRateLimit(`touch-public-match:${ip}`, 1200, 3600))) {
      return { ok: true };
    }
    const staleBefore = new Date(Date.now() - 20_000).toISOString();
    await supabaseAdmin
      .from("public_matches")
      .update({ last_activity_at: new Date().toISOString() })
      .eq("game_id", data.game_id)
      .lt("last_activity_at", staleBefore);
    return { ok: true };
  });

export const removePublicMatch = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ game_id: z.string().min(1).max(16) }).parse(input))
  .handler(async ({ data, context }) => {
    // Audit L38: only the listing's own host may remove it. A seated
    // non-host last-human-out cleanup now falls back to the 5-minute
    // activity expiry instead of deleting another host's listing.
    await supabaseAdmin
      .from("public_matches")
      .delete()
      .eq("game_id", data.game_id)
      .eq("host_id", context.userId);
    return { ok: true };
  });

type Listing = {
  game_id: string;
  host_name: string;
  mode: string;
  max_seats: number;
  seats_taken: number;
  status: string;
};

// Listing liveness (Ronya's rule, 2026-10-21): a listing closes only when
// the room is empty or there has been no activity at all for 5 minutes.
// Games can continue without the original host, so host departure alone
// never closes a listing. Participants heartbeat via touchPublicMatch;
// an empty room generates no heartbeats and expires on the same rule.

// Guests can browse public matches without an account, so this endpoint
// intentionally has no auth middleware.
export const listPublicMatches = createServerFn({ method: "GET" })
  .handler(async (): Promise<{ rows: Listing[] }> => {
    const cutoff = new Date(Date.now() - ACTIVITY_TTL_MINUTES * 60 * 1000).toISOString();
    // Best-effort cleanup of inactive rows.
    void supabaseAdmin.from("public_matches").delete().lt("last_activity_at", cutoff);

    const { data: matches, error } = await supabaseAdmin
      .from("public_matches")
      .select("game_id, host_id, host_name, mode, max_seats, seats_taken, status, created_at, last_activity_at")
      .gte("last_activity_at", cutoff)
      .order("created_at", { ascending: false })
      .limit(300);
    if (error) throw new Response(error.message, { status: 500 });
    // Zombie sweep: a live room heartbeats within a second of opening
    // and every 30s after, so a row whose activity never advanced past
    // creation is a room whose page died on arrival (app killed, tab
    // discarded) — its host is gone and nobody can join a game that is
    // not running. Drop those once they are 90s old instead of letting
    // them squat in the lobby for the full inactivity window.
    const nowMs = Date.now();
    const live = (matches ?? []).filter((m) => {
      const createdMs = new Date(m.created_at).getTime();
      const activityMs = new Date(m.last_activity_at).getTime();
      const neverActive = activityMs - createdMs < 2000;
      const zombie = neverActive && nowMs - createdMs > 90_000;
      if (zombie) {
        void supabaseAdmin.from("public_matches").delete().eq("game_id", m.game_id);
      }
      return !zombie;
    });
    // Defensive dedupe: keep only the most recent listing per host.
    // Discord-hosted rows all carry host_id null, so key those by game_id
    // instead: keying nulls together would hide every Discord game but one.
    const seen = new Set<string>();
    const rows: Listing[] = [];
    // Audit M16: null-host (Discord guest) listings are unauthenticated,
    // so cap how many can appear in one lobby page. Authenticated hosts
    // keep the rest of the page even during a guest-listing flood.
    let nullHostShown = 0;
    for (const m of live) {
      if (rows.length >= 100) break;
      const key = m.host_id ?? `game:${m.game_id}`;
      if (seen.has(key)) continue;
      if (!m.host_id && nullHostShown >= 25) continue;
      seen.add(key);
      if (!m.host_id) nullHostShown++;
      rows.push({
        game_id: m.game_id,
        host_name: m.host_name,
        mode: m.mode,
        max_seats: m.max_seats,
        seats_taken: m.seats_taken ?? 1,
        // Started games stay listed (Ronya, 2026-10-27) so their players
        // can find the room and rejoin with their seat.
        status: m.status === "playing" ? "playing" : "lobby",
      });
    }
    return { rows };
  });
