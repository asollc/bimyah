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
  // Proof of hosting: the host session's member token. Its SHA-256
  // hash is stored on the host's game_room_members row at room
  // creation, and only the host client knows the plaintext.
  member_token: z.string().min(16).max(128).optional(),
}).refine((d) => (d.seats_taken ?? 1) <= d.max_seats, {
  message: "seats_taken cannot exceed max_seats",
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
  const settled = run.catch(() => {});
  createChains.set(hostId, settled);
  // Evict once settled and still the latest chain for this host
  // (audit 2026-12-25 #109), so the map does not grow per host
  // for the life of the worker.
  void settled.then(() => {
    if (createChains.get(hostId) === settled) createChains.delete(hostId);
  });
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
      // The proof is the host member token, NOT host_uid === userId:
      // room transport identity is an anonymous uid (roomClient.ts),
      // so host_uid never equals the host's account id and the old
      // comparison 403'd every web-hosted public lobby, which is why
      // public matches never listed (Ronya bug report 2026-12-20).
      const { data: room, error: roomErr } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
        .from("game_rooms")
        .select("code, host_uid, expires_at")
        .eq("code", data.game_id)
        .maybeSingle();
      let proofOk = !!room && room.host_uid === userId;
      if (!proofOk && room && data.member_token) {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(data.member_token),
        );
        const tokenHash = Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        const { data: hostMember } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
          .from("game_room_members")
          .select("code")
          .eq("code", data.game_id)
          .eq("role", "host")
          .eq("token_hash", tokenHash)
          .maybeSingle();
        proofOk = !!hostMember;
      }
      if (
        roomErr ||
        !room ||
        !proofOk ||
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
        game_id: z.string().regex(/^[0-9]{4}$/),
        seats_taken: z.number().int().min(1).max(8),
        status: z.enum(["lobby", "playing"]).optional(),
        // Same host proof as createPublicMatch (audit 2026-12-25
        // #55). Clients must send the host member token; without it
        // a former host could revive an expired listing over a
        // later private room reusing the code.
        member_token: z.string().min(8).max(200).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const { data: room, error: roomErr } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from("game_rooms")
      .select("code, host_uid, expires_at")
      .eq("code", data.game_id)
      .maybeSingle();
    let proofOk = !!room && room.host_uid === userId;
    if (!proofOk && room && data.member_token) {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(data.member_token),
      );
      const tokenHash = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const { data: hostMember } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
        .from("game_room_members")
        .select("code")
        .eq("code", data.game_id)
        .eq("role", "host")
        .eq("token_hash", tokenHash)
        .maybeSingle();
      proofOk = !!hostMember;
    }
    if (
      roomErr ||
      !room ||
      !proofOk ||
      new Date(room.expires_at).getTime() <= Date.now()
    ) {
      throw new Response("Only the host of a live room can update its listing", {
        status: 403,
      });
    }
    const { data: listing } = await supabaseAdmin
      .from("public_matches")
      .select("max_seats")
      .eq("game_id", data.game_id)
      .eq("host_id", userId)
      .maybeSingle();
    if (!listing) return { ok: true };
    // An expired listing cannot be revived by an update; the host
    // lists again through createPublicMatch. seats_taken clamps to
    // the stored max_seats (audit 2026-12-25 #108).
    const cutoff = new Date(
      Date.now() - ACTIVITY_TTL_MINUTES * 60 * 1000,
    ).toISOString();
    await supabaseAdmin
      .from("public_matches")
      .update({
        seats_taken: Math.min(data.seats_taken, listing.max_seats),
        ...(data.status ? { status: data.status } : {}),
        last_activity_at: new Date().toISOString(),
      })
      .eq("game_id", data.game_id)
      .eq("host_id", userId)
      .gte("last_activity_at", cutoff);
    return { ok: true };
  });

// Activity heartbeat for a public listing. Called periodically by EVERY
// participant in the room (host, players, spectators, including guests, so
// no auth middleware). A room can outlive its original host, so activity
// from anyone keeps the listing up. No row matches for private games, which
// makes this a safe no-op there.
export const touchPublicMatch = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z
      .object({
        game_id: z.string().min(1).max(16),
        member_token: z.string().min(8).max(200).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    // Participant proof (audit 2026-12-25 #110): the heartbeat
    // only lands for a caller holding a member token bound to
    // this room, so a stranger who knows the code cannot keep a
    // dead listing alive. Guests hold member tokens too, so this
    // stays unauthenticated. Discord-hosted listings heartbeat
    // server-side in the Discord game route, not here.
    if (!data.member_token) return { ok: true };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(data.member_token),
    );
    const tokenHash = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const { data: member } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from("game_room_members")
      .select("code")
      .eq("code", data.game_id)
      .eq("token_hash", tokenHash)
      .maybeSingle();
    if (!member) return { ok: true };
    const { getRequest } = await import("@tanstack/react-start/server");
    const headers = getRequest()?.headers;
    const ip = headers?.get("cf-connecting-ip") ?? "unknown";
    if (!(await checkRateLimit(`touch-public-match:${ip}`, 600, 3600))) {
      return { ok: true };
    }
    const staleBefore = new Date(Date.now() - 20_000).toISOString();
    // A touch can keep a live listing alive but can never revive
    // one already past the activity TTL (audit 2026-12-25 #110).
    const cutoff = new Date(
      Date.now() - ACTIVITY_TTL_MINUTES * 60 * 1000,
    ).toISOString();
    await supabaseAdmin
      .from("public_matches")
      .update({ last_activity_at: new Date().toISOString() })
      .eq("game_id", data.game_id)
      .lt("last_activity_at", staleBefore)
      .gte("last_activity_at", cutoff);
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
let listCache: { at: number; rows: Listing[] } | null = null;
let lastExpirySweepAt = 0;

export const listPublicMatches = createServerFn({ method: "GET" })
  .handler(async (): Promise<{ rows: Listing[] }> => {
    // Per-IP cap plus a 5 second snapshot (audit 2026-12-25 #111):
    // the lobby is identical for every viewer, so a flood cannot
    // amplify into unbounded scans and deletes.
    const { getRequest } = await import("@tanstack/react-start/server");
    const headers = getRequest()?.headers;
    const ip = headers?.get("cf-connecting-ip") ?? "unknown";
    if (!(await checkRateLimit(`list-public-matches:${ip}`, 120, 60))) {
      if (listCache) return { rows: listCache.rows };
      throw new Response("Too many requests. Try again in a bit.", { status: 429 });
    }
    if (listCache && Date.now() - listCache.at < 5_000) {
      return { rows: listCache.rows };
    }
    const cutoff = new Date(Date.now() - ACTIVITY_TTL_MINUTES * 60 * 1000).toISOString();
    // Expiry cleanup at most once a minute, and awaited: a voided
    // PostgREST builder never executes.
    if (Date.now() - lastExpirySweepAt > 60_000) {
      lastExpirySweepAt = Date.now();
      await supabaseAdmin.from("public_matches").delete().lt("last_activity_at", cutoff);
    }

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
      // Zombie rows are filtered out here and removed by the
      // throttled expiry sweep once they pass the activity TTL.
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
    listCache = { at: Date.now(), rows };
    return { rows };
  });
