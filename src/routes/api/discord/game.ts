// POST /api/discord/game
// Proxy for Discord Activity game operations.
// Discord's iframe blocks direct Supabase requests, so the client
// talks to us and we talk to Supabase server-side.
//
// Host capability (2026-12-12 security audit, finding 13): creating a
// game mints a random host secret, returned once in the create response.
// Only its SHA-256 hash is stored (discord_games.host_secret_hash).
// update/getIntents/destroy require that secret. Host actions fail
// closed when no hash is stored (2026-12-18 audit #29/#162): rooms are
// ephemeral (2h TTL), so a null-hash room is either long dead or the
// migration is missing, and neither may degrade to code-only host
// access. get/sendIntent remain code-only for joiners.
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { redactStateForViewer } from "@/game/redactState";
import type { GameState } from "@/game/types";

const CODE_RE = /^[0-9]{4,12}$/;
const MAX_STATE_BYTES = 512 * 1024;
const MAX_INTENT_BYTES = 16 * 1024;
// Audit M15/M16: Discord rooms and their public listings are
// unauthenticated by design (guest Activity flow), so they expire.
// The host client heartbeats state writes every minute while alive
// (discordPolling), so a room idle past the TTL is abandoned: reap it
// and free its code instead of letting abandoned rows exhaust the
// 4-digit code space.
const GAME_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_PENDING_INTENTS = 200;
const MAX_NULL_HOST_LISTINGS = 25;
const LISTING_ACTIVE_MS = 5 * 60 * 1000;

// Best-effort per-IP rate limits. Worker isolates are not shared, so
// this blunts single-source floods rather than guaranteeing a global
// cap; the listing quota and TTL below are the durable controls.
// Each bucket remembers its own window (#166): cleanup must judge a
// bucket against its own window, not the window of whichever action
// triggered the sweep, or the hourly create bucket resets after 60s.
const rateLog = new Map<string, { times: number[]; windowMs: number }>();
function rateOk(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const bucket = rateLog.get(key);
  const recent = (bucket?.times ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    rateLog.set(key, { times: recent, windowMs });
    return false;
  }
  recent.push(now);
  rateLog.set(key, { times: recent, windowMs });
  if (rateLog.size > 4096) {
    for (const [k, v] of rateLog) {
      if (v.times.every((t) => now - t >= v.windowMs)) rateLog.delete(k);
    }
  }
  return true;
}
function clientIp(request: Request): string {
  // Only cf-connecting-ip is proxy-set (#170). x-forwarded-for is
  // caller-controlled on any path Cloudflare did not stamp, so
  // trusting it let rotating headers reset every bucket. Callers
  // without the Cloudflare header share one bucket.
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

/** Relay rooms (server-authoritative, 2026-12-24) are joinable from
 *  the Discord Activity through this same polling route: when no
 *  discord_games row exists, forward get/sendIntent to the room
 *  object. Discord-hosted rooms still use the legacy host path. */
async function relayFallback(
  code: string,
  body: Record<string, unknown>,
): Promise<Response | null> {
  try {
    const { env } = await import("cloudflare:workers");
    const { relayPoll } = await import("@/relay/handler");
    const res = await relayPoll(env as never, code, body);
    if (!res) return null;
    // Rewrap: returning the Durable Object stub response directly
    // through the TanStack route throws HTTPError (verified live
    // and locally, 2026-12-24).
    return new Response(await res.text(), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  } catch {
    return null;
  }
}

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing Supabase env vars");
  return createClient(url, key);
}

type Supabase = ReturnType<typeof getSupabase>;

function bad(error: string, status = 400) {
  return Response.json({ ok: false, error }, { status });
}

function validCode(code: unknown): code is string {
  return typeof code === "string" && CODE_RE.test(code);
}

function jsonSize(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? Infinity;
  } catch {
    return Infinity;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function newHostSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Constant-time compare of two hex digests.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Per-seat bearer tokens (hidden-cards fix 2026-12-12). The polling
// store holds the full state; get returns only the redacted copy the
// presented token is entitled to (spectator view with no token), and
// sendIntent stamps the bound seat onto the intent so the host can
// reject actor spoofing. Only token hashes are stored, in
// discord_games.seat_tokens: { [seatId]: { hash, role, accountId } }.
type SeatTokenEntry = {
  hash: string;
  role: string;
  accountId?: string | null;
  /** True only when the token holder proved the account with a
   *  Supabase JWT via claimAccount (#38). Host-supplied accountId
   *  alone never counts for match-result credit. */
  accountVerified?: boolean;
  /** Fresh reentry code after a reclaim rotation (#14), readable
   *  only by the bound seat token through get. */
  reentryCode?: string;
  /** Last get poll by the bound token, for reclaim liveness (#14). */
  seenAt?: number;
  at?: number;
};
type SeatTokens = Record<string, SeatTokenEntry>;

function seatForToken(
  tokens: SeatTokens | null | undefined,
  tokenHash: string | null,
): { seatId: string; entry: SeatTokenEntry } | null {
  if (!tokens || !tokenHash) return null;
  for (const [seatId, entry] of Object.entries(tokens)) {
    if (entry && typeof entry.hash === "string" && timingSafeEqual(entry.hash, tokenHash)) {
      return { seatId, entry };
    }
  }
  return null;
}

async function tokenHashOf(token: unknown): Promise<string | null> {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) {
    return null;
  }
  return sha256Hex(token);
}

// Seat-token writes are read-modify-write on one jsonb object, so
// concurrent spectator joins and host bindSeat calls could clobber
// each other (#117). Verify-and-retry without a stale desired
// snapshot (#171): each attempt re-reads current state, validates
// the mutation against that fresh snapshot (returning false aborts
// with no write, #57), writes, re-reads, and checks the caller's
// own effect landed. A concurrent writer clobbered by our write
// sees its verify fail and retries on fresh state, which is how
// entries union; a deletion racing our stale read is re-applied by
// the deleter's retry instead of being resurrected for good.
// hostHash conditions every read/write on the verified room
// incarnation (#173). Bounded attempts; a durable fix is an atomic
// jsonb-merge RPC or a row-per-token table, flagged for the SQL
// batch. Returns the final tokens, or null on failure/abort.
async function mergeSeatTokens(
  supabase: Supabase,
  code: string,
  mutate: (tokens: SeatTokens) => boolean | void,
  opts: {
    hostHash?: string;
    verify?: (tokens: SeatTokens) => boolean;
  } = {},
): Promise<SeatTokens | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let readQuery = supabase
      .from("discord_games")
      .select("seat_tokens")
      .eq("code", code);
    if (opts.hostHash) readQuery = readQuery.eq("host_secret_hash", opts.hostHash);
    const { data: game, error: readErr } = await readQuery.maybeSingle();
    if (readErr || !game) return null;
    const current: SeatTokens =
      ((game as { seat_tokens?: SeatTokens }).seat_tokens) ?? {};
    const merged: SeatTokens = { ...current };
    if (mutate(merged) === false) return null;
    let writeQuery = supabase
      .from("discord_games")
      .update({ seat_tokens: merged })
      .eq("code", code);
    if (opts.hostHash) {
      writeQuery = writeQuery.eq("host_secret_hash", opts.hostHash);
    }
    const { data: written, error: writeErr } = await writeQuery.select("code");
    if (writeErr) return null;
    if (!written || written.length === 0) return null;
    let afterQuery = supabase
      .from("discord_games")
      .select("seat_tokens")
      .eq("code", code);
    if (opts.hostHash) afterQuery = afterQuery.eq("host_secret_hash", opts.hostHash);
    const { data: after } = await afterQuery.maybeSingle();
    const afterTokens: SeatTokens =
      ((after as { seat_tokens?: SeatTokens } | null)?.seat_tokens) ?? {};
    if (!opts.verify || opts.verify(afterTokens)) return afterTokens;
  }
  return null;
}

// Reentry codes must never be stored server-side, whatever the host
// client sent (defense in depth behind the client's own strip).
function stripStoredSecrets(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const s = state as Record<string, unknown>;
  if (!Array.isArray(s.players)) return state;
  return {
    ...s,
    players: s.players.map((p) => {
      if (!p || typeof p !== "object") return p;
      const { reentryCode: _dropped, ...rest } = p as Record<string, unknown>;
      return rest;
    }),
  };
}

// Returns the verified host-secret hash when the caller may act as
// host, else an error Response. Callers condition every mutation on
// that hash (#173) so an action authorized against one room cannot
// land on a successor room that reused the code.
async function requireHost(
  supabase: Supabase,
  code: string,
  hostSecret: unknown,
): Promise<{ hash: string } | Response> {
  const { data, error } = await supabase
    .from("discord_games")
    .select("host_secret_hash")
    .eq("code", code)
    .maybeSingle();
  if (error) {
    // Column missing means the host_secret_hash migration has not been
    // applied. Fail closed (#29): host actions are refused, never
    // degraded to code-only, or anyone with the room code is host.
    if (/host_secret_hash/.test(error.message)) {
      return bad("Host authentication unavailable", 503);
    }
    throw error;
  }
  if (!data) return bad("Game not found", 404);
  const stored = (data as { host_secret_hash?: string | null }).host_secret_hash;
  // Null hash: a pre-host-secret room. Rooms live at most GAME_TTL_MS,
  // so no legitimate one survives; refuse host actions (#29/#162)
  // instead of letting the room code alone act as host (which also
  // exposed queued reentry codes via getIntents).
  if (!stored) return bad("Host authentication unavailable", 503);
  if (typeof hostSecret !== "string" || hostSecret.length < 32) {
    return bad("Host secret required", 403);
  }
  const presented = await sha256Hex(hostSecret);
  if (!timingSafeEqual(presented, stored)) return bad("Invalid host secret", 403);
  return { hash: stored };
}

// Delete abandoned rooms (and their queued intents and listings).
// Best-effort: a failure here must never block a legitimate create.
async function reapStaleGames(supabase: Supabase): Promise<void> {
  const cutoff = new Date(Date.now() - GAME_TTL_MS).toISOString();
  try {
    const { data } = await supabase
      .from("discord_games")
      .select("code")
      .lt("updated_at", cutoff)
      .limit(200);
    const codes = (data ?? []).map((r: { code: string }) => r.code);
    if (codes.length === 0) return;
    // Delete only rows still past the cutoff in the delete statement
    // itself (#163): a host heartbeat or a fresh game reusing the code
    // between the select and the delete must survive the reap. Intents
    // and listings are cleared only for codes actually deleted.
    const { data: deleted } = await supabase
      .from("discord_games")
      .delete()
      .in("code", codes)
      .lt("updated_at", cutoff)
      .select("code");
    const gone = (deleted ?? []).map((r: { code: string }) => r.code);
    if (gone.length === 0) return;
    await supabase.from("discord_intents").delete().in("code", gone);
    await supabase
      .from("public_matches")
      .delete()
      .in("game_id", gone)
      .is("host_id", null);
  } catch {
    /* reaping is best-effort */
  }
}

function cleanListingFields(state: Record<string, unknown>) {
  const hostName =
    typeof state.hostName === "string"
      ? state.hostName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 32)
      : "";
  const mode = ["standard", "tournament", "training"].includes(state.mode as string)
    ? (state.mode as string)
    : "standard";
  // Discord guest hosts are unauthenticated, so there is no Bimyah!+
  // entitlement to check (#119): cap the public listing at the free
  // 4 seats, matching the web createPublicMatch rule for 5-8.
  const maxSeats =
    typeof state.maxSeats === "number" &&
    Number.isInteger(state.maxSeats) &&
    state.maxSeats >= 2 &&
    state.maxSeats <= 4
      ? state.maxSeats
      : 4;
  return { hostName: hostName || "Discord Host", mode, maxSeats };
}

export const Route = createFileRoute("/api/discord/game")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const body = await request.json();
          const { action } = body;
          const supabase = getSupabase();

          if (action === "create") {
            const { code, state } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!state || typeof state !== "object") return bad("Invalid state");
            if (jsonSize(state) > MAX_STATE_BYTES) return bad("State too large", 413);
            if (!rateOk(`create:${clientIp(request)}`, 60, 60 * 60 * 1000)) {
              return bad("Too many games created", 429);
            }
            await reapStaleGames(supabase);
            // A live web (private-channel) room with this code would
            // divert joiners between transports; treat as taken so
            // the host retries with a fresh code.
            try {
              const { data: webRoom } = await supabase
                .from("game_rooms")
                .select("code")
                .eq("code", code)
                .gt("expires_at", new Date().toISOString())
                .maybeSingle();
              if (webRoom) return bad("Code taken", 409);
            } catch { /* table may not exist on legacy deploys */ }
            // Same for a live public listing owned by an authenticated
            // web host (#54/#164): creating over it would advertise
            // this guest game under that host's name. A stale listing
            // (past the activity window) does not block reuse.
            try {
              const activeSince = new Date(Date.now() - LISTING_ACTIVE_MS).toISOString();
              const { data: listing } = await supabase
                .from("public_matches")
                .select("game_id, host_id")
                .eq("game_id", code)
                .not("host_id", "is", null)
                .gte("last_activity_at", activeSince)
                .maybeSingle();
              if (listing) return bad("Code taken", 409);
            } catch { /* listing check is best-effort; update/destroy stay scoped */ }
            const hostSecret = newHostSecret();
            const hostSecretHash = await sha256Hex(hostSecret);
            const { data: createdGame, error } = await supabase
              .from("discord_games")
              .insert({ code, state: stripStoredSecrets(state), host_secret_hash: hostSecretHash, seat_tokens: {} })
              .select("instance_id")
              .maybeSingle();
            // No legacy fallback insert (#29): a game stored without a
            // host hash would be code-only hostable by anyone. If the
            // migration is missing, creation fails closed instead.
            if (error) {
              if (/host_secret_hash|seat_tokens/.test(error.message)) {
                return bad("Host authentication unavailable", 503);
              }
              throw error;
            }
            // A fresh room starts with an empty intent queue: intents
            // queued for a previous room that held this code must never
            // replay into this one (audit M15).
            try {
              await supabase.from("discord_intents").delete().eq("code", code);
            } catch {
              /* best-effort */
            }
            // Same for prior match results under this code (#174),
            // mirroring web create_game_room: a reused code must not
            // judge the new match against a previous room's result.
            try {
              await supabase.from("game_match_results").delete().eq("code", code);
            } catch {
              /* best-effort */
            }
            // Also list in public_matches for cross-play visibility
            // (host_id is null for Discord guest hosts). Listing fields
            // are validated like the authenticated create path, and the
            // number of live null-host listings is capped so unauthenticated
            // creates cannot flood the lobby (audit M16). The game itself
            // is created either way; only the listing is skipped at cap.
            try {
              const listing = cleanListingFields(state);
              const { error: listingErr } = await supabase
                .from("public_matches")
                .insert({
                  game_id: code,
                  host_id: null,
                  host_name: listing.hostName,
                  mode: listing.mode,
                  max_seats: listing.maxSeats,
                  seats_taken: 1,
                  status: "lobby",
                  last_activity_at: new Date().toISOString(),
                });
              if (!listingErr) {
                // Cap enforcement after insert (#165): count-then-insert
                // let concurrent creates all pass under the cap. Now
                // the newest MAX_NULL_HOST_LISTINGS live null-host
                // listings stand and overflow listings are trimmed
                // (the games themselves still run).
                const activeSince = new Date(Date.now() - LISTING_ACTIVE_MS).toISOString();
                const { data: live } = await supabase
                  .from("public_matches")
                  .select("game_id")
                  .is("host_id", null)
                  .gte("last_activity_at", activeSince)
                  .order("last_activity_at", { ascending: false })
                  .limit(200);
                // Trim everything beyond the newest cap (not just
                // self): interleaved creates each see a different
                // snapshot, and deleting the overflow rows is
                // idempotent across concurrent trimmers. The lobby
                // only ever shows the newest 25 null-host listings.
                const overflow = (live ?? [])
                  .slice(MAX_NULL_HOST_LISTINGS)
                  .map((r: { game_id: string }) => r.game_id);
                if (overflow.length > 0) {
                  await supabase
                    .from("public_matches")
                    .delete()
                    .in("game_id", overflow)
                    .is("host_id", null);
                }
              }
            } catch {
              /* public listing is best-effort */
            }
            return Response.json({
              ok: true,
              hostSecret,
              instanceId:
                (createdGame as { instance_id?: string } | null)
                  ?.instance_id ?? null,
            });
          }

          if (action === "get") {
            const { code, seatToken } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`get:${clientIp(request)}`, 900, 60 * 1000)) {
              return bad("Too many requests", 429);
            }
            const { data, error } = await supabase
              .from("discord_games")
              .select("state, updated_at, seat_tokens, instance_id")
              .eq("code", code)
              .maybeSingle();
            if (error) {
              // Legacy table without the newer columns: still never
              // hand out the full state; spectator redaction only.
              if (!/updated_at|seat_tokens/.test(error.message)) throw error;
              const legacy = await supabase
                .from("discord_games")
                .select("state")
                .eq("code", code)
                .single();
              if (legacy.error) throw legacy.error;
              return Response.json({
                ok: true,
                state: redactStateForViewer(legacy.data.state as GameState, null),
              });
            }
            if (!data) {
              const relay = await relayFallback(code, {
                action: "get",
                seatToken,
                asSpectator: body.asSpectator === true,
                spectatorId: body.spectatorId,
              });
              if (relay) return relay;
              return bad("Game not found", 404);
            }
            const updatedAt = (data as { updated_at?: string }).updated_at;
            if (updatedAt && Date.now() - new Date(updatedAt).getTime() > GAME_TTL_MS) {
              await reapStaleGames(supabase);
              return bad("Game not found", 404);
            }
            const bound = seatForToken(
              (data as { seat_tokens?: SeatTokens }).seat_tokens,
              await tokenHashOf(seatToken),
            );
            const viewerId =
              bound && bound.entry.role === "player" ? bound.seatId : null;
            // Liveness stamp for reclaim seatConnected (#14), at most
            // every 15s per seat so polling stays cheap. Best-effort.
            if (
              bound &&
              bound.entry.role === "player" &&
              (typeof bound.entry.seenAt !== "number" ||
                Date.now() - bound.entry.seenAt > 15_000)
            ) {
              const seatId = bound.seatId;
              const hash = bound.entry.hash;
              void mergeSeatTokens(supabase, code, (t) => {
                if (t[seatId]?.hash === hash) {
                  t[seatId] = { ...t[seatId], seenAt: Date.now() };
                }
              }).catch(() => {});
            }
            return Response.json({
              ok: true,
              instanceId:
                (data as { instance_id?: string }).instance_id ?? null,
              state: redactStateForViewer(data.state as GameState, viewerId),
              boundSeatId: bound?.seatId ?? null,
              boundRole: bound?.entry.role ?? null,
              // Rotated reentry code, only to the bound seat token (#14).
              reentryCode:
                bound && bound.entry.role === "player"
                  ? (bound.entry.reentryCode ?? null)
                  : null,
            });
          }

          if (action === "update") {
            const { code, state, hostSecret } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }

            if (!state || typeof state !== "object") return bad("Invalid state");
            if (jsonSize(state) > MAX_STATE_BYTES) return bad("State too large", 413);
            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            const { data: updatedRows, error } = await supabase
              .from("discord_games")
              .update({ state: stripStoredSecrets(state), updated_at: new Date().toISOString() })
              .eq("code", code)
              .eq("host_secret_hash", host.hash)
              .select("code");
            if (error) throw error;
            if (!updatedRows || updatedRows.length === 0) {
              return bad("Game not found", 404);
            }
            // Keep the public listing in sync (Ronya, 2026-10-27): started
            // Discord games stay listed as 'playing' so their players can
            // find the room and rejoin with their seat.
            try {
              const patch: Record<string, unknown> = {
                status: state?.status && state.status !== "lobby" ? "playing" : "lobby",
                last_activity_at: new Date().toISOString(),
              };
              if (Array.isArray(state?.players)) {
                patch.seats_taken = Math.max(1, state.players.length);
              }
              // Scoped to guest listings (#54/#164): never rewrite an
              // authenticated web host's listing for the same code.
              await supabase
                .from("public_matches")
                .update(patch)
                .eq("game_id", code)
                .is("host_id", null);
            } catch {
              /* public listing is best-effort */
            }
            return Response.json({ ok: true });
          }

          if (action === "sendIntent") {
            const { code, intent, seatToken } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!intent || typeof intent !== "object") return bad("Invalid intent");
            if (jsonSize(intent) > MAX_INTENT_BYTES) return bad("Intent too large", 413);
            if (!rateOk(`intent:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many intents", 429);
            }
            // Every intent carries the sender's seat token. The server
            // stamps the bound seat onto the stored intent; the host
            // rejects intents whose actor is not that seat. Unbound
            // tokens may only addPlayer, reclaimSeat, or register as
            // a spectator (self-join, capped).
            const tokenHash = await tokenHashOf(seatToken);
            if (!tokenHash) return bad("Seat token required", 403);
            const { data: game, error: gameError } = await supabase
              .from("discord_games")
              .select("code, updated_at, seat_tokens")
              .eq("code", code)
              .maybeSingle();
            if (gameError && !/updated_at|seat_tokens/.test(gameError.message)) {
              throw gameError;
            }
            if (!gameError) {
              if (!game) {
                const relay = await relayFallback(code, {
                  action: "sendIntent",
                  seatToken,
                  intent,
                });
                if (relay) return relay;
                return bad("Game not found", 404);
              }
              const updatedAt = (game as { updated_at?: string }).updated_at;
              if (updatedAt && Date.now() - new Date(updatedAt).getTime() > GAME_TTL_MS) {
                await reapStaleGames(supabase);
                return bad("Game not found", 404);
              }
            }
            const tokens: SeatTokens =
              ((game as { seat_tokens?: SeatTokens } | null)?.seat_tokens) ?? {};
            let bound = seatForToken(tokens, tokenHash);
            const kind = (intent as Record<string, unknown>).kind;
            if (!bound && kind === "addSpectator") {
              const spec = (intent as Record<string, unknown>).spectator as
                | Record<string, unknown>
                | undefined;
              const specId = spec?.id;
              if (
                typeof specId !== "string" ||
                !/^[A-Za-z0-9_-]{1,64}$/.test(specId) ||
                tokens[specId]
              ) {
                return bad("Invalid spectator", 403);
              }
              // Only unexpired spectator bindings count toward the cap
              // (#118); entries stamped before `at` existed still count.
              const specCount = Object.values(tokens).filter(
                (t) =>
                  t.role === "spectator" &&
                  (typeof t.at !== "number" || Date.now() - t.at < GAME_TTL_MS),
              ).length;
              if (specCount >= 20) return bad("Spectators full", 403);
              const entry: SeatTokenEntry = {
                hash: tokenHash,
                role: "spectator",
                accountId:
                  typeof spec?.accountId === "string" ? spec.accountId : null,
                at: Date.now(),
              };
              const merged = await mergeSeatTokens(
                supabase,
                code,
                (t) => {
                  // Revalidate against the merged snapshot (#57):
                  // concurrent registrations that passed the stale
                  // pre-check must not union past the cap, and a
                  // spectator id must never overwrite a player (or
                  // another spectator) binding.
                  const existing = t[specId];
                  if (existing && existing.hash !== tokenHash) return false;
                  const count = Object.entries(t).filter(
                    ([id, e]) =>
                      id !== specId &&
                      e.role === "spectator" &&
                      (typeof e.at !== "number" ||
                        Date.now() - e.at < GAME_TTL_MS),
                  ).length;
                  if (!existing && count >= 20) return false;
                  t[specId] = entry;
                },
                { verify: (t) => t[specId]?.hash === tokenHash },
              );
              if (!merged || merged[specId]?.hash !== tokenHash) {
                return bad("Spectator join failed", 503);
              }
              bound = { seatId: specId, entry };
            }
            // Unbound tokens may only join (#116): anything else would
            // let a code-knower flood the shared queue with junk kinds
            // and block legitimate players. Bound players/spectators
            // are unaffected.
            if (
              !bound &&
              kind !== "addPlayer" &&
              kind !== "reclaimSeat" &&
              kind !== "addSpectator"
            ) {
              return bad("Seat token not bound", 403);
            }
            // Spectators are unauthenticated and self-registered
            // (#121): only spectator actions, and a small per-token
            // pending quota so one spectator cannot fill the shared
            // queue and starve bound players.
            if (bound?.entry.role === "spectator") {
              if (
                kind !== "addSpectator" &&
                kind !== "removeSpectator" &&
                kind !== "chat"
              ) {
                return bad("Spectators cannot send that intent", 403);
              }
              const { count: ownCount } = await supabase
                .from("discord_intents")
                .select("id", { count: "exact", head: true })
                .eq("code", code)
                .filter("intent->>_tokenHash", "eq", tokenHash);
              if ((ownCount ?? 0) >= 10) {
                return bad("Intent queue full", 429);
              }
            }
            const { count } = await supabase
              .from("discord_intents")
              .select("id", { count: "exact", head: true })
              .eq("code", code);
            if ((count ?? 0) >= MAX_PENDING_INTENTS) {
              return bad("Intent queue full", 429);
            }
            if (!bound) {
              // Unbound join intents get a small sub-cap well below the
              // shared queue cap (#116), so a join flood cannot starve
              // bound players' moves.
              const { count: unboundCount } = await supabase
                .from("discord_intents")
                .select("id", { count: "exact", head: true })
                .eq("code", code)
                .filter("intent->_seatId", "is", "null");
              if ((unboundCount ?? 0) >= 20) {
                return bad("Intent queue full", 429);
              }
            }
            const stamped = {
              ...(intent as Record<string, unknown>),
              _seatId: bound?.seatId ?? null,
              _role: bound?.entry.role ?? null,
              _tokenHash: tokenHash,
            };
            const { error } = await supabase
              .from("discord_intents")
              .insert({ code, intent: stamped });
            if (error) throw error;
            // A spectator leaving revokes its own token binding (#118)
            // so departed spectators stop counting toward the cap and
            // cannot stamp further intents. The queued removeSpectator
            // intent above still reaches the host.
            if (
              kind === "removeSpectator" &&
              bound?.entry.role === "spectator" &&
              (intent as Record<string, unknown>).spectatorId === bound.seatId
            ) {
              const leaving = bound.seatId;
              await mergeSeatTokens(
                supabase,
                code,
                (t) => {
                  if (t[leaving]?.hash === tokenHash) delete t[leaving];
                },
                { verify: (t) => t[leaving]?.hash !== tokenHash },
              );
            }
            return Response.json({ ok: true });
          }

          if (action === "bindSeat") {
            // Host confirms an accepted addPlayer/reclaimSeat: bind
            // the joiner's token hash to the seat so its state gets
            // and intents are seat-scoped from then on.
            const { code, hostSecret, seatId, tokenHash, accountId, reentryCode } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }

            if (
              typeof seatId !== "string" ||
              !/^[A-Za-z0-9_-]{1,64}$/.test(seatId) ||
              typeof tokenHash !== "string" ||
              !/^[0-9a-f]{64}$/.test(tokenHash)
            ) {
              return bad("Invalid seat binding");
            }
            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            const merged = await mergeSeatTokens(
              supabase,
              code,
              (tokens) => {
                const prior = tokens[seatId];
                for (const [id, entry] of Object.entries(tokens)) {
                  if (entry.hash === tokenHash && id !== seatId) delete tokens[id];
                }
                tokens[seatId] = {
                  hash: tokenHash,
                  role: "player",
                  // Host-supplied accountId is a display hint only
                  // (#38); it counts for result credit only after
                  // the token holder proves it via claimAccount.
                  // A rebind of the same token+account keeps a
                  // verification already earned.
                  accountId: typeof accountId === "string" ? accountId : null,
                  accountVerified:
                    prior?.hash === tokenHash &&
                    prior?.accountVerified === true &&
                    prior?.accountId === accountId,
                  ...(typeof reentryCode === "string" &&
                  /^[0-9]{4}$/.test(reentryCode)
                    ? { reentryCode }
                    : {}),
                  seenAt: Date.now(),
                  at: Date.now(),
                };
              },
              {
                hostHash: host.hash,
                // Never report success for a binding that did not
                // land (#171).
                verify: (tokens) => tokens[seatId]?.hash === tokenHash,
              },
            );
            if (!merged) return bad("Seat binding failed", 409);
            return Response.json({ ok: true });
          }

          if (action === "unbindSeat") {
            // Host revokes a seat/spectator token binding (#118), e.g.
            // when removeSpectator is applied host-side. Client wiring
            // is outside this route; spectator self-unbind on leave is
            // handled in sendIntent.
            const { code, hostSecret, seatId } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }
            if (
              typeof seatId !== "string" ||
              !/^[A-Za-z0-9_-]{1,64}$/.test(seatId)
            ) {
              return bad("Invalid seat binding");
            }
            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            const merged = await mergeSeatTokens(
              supabase,
              code,
              (tokens) => {
                delete tokens[seatId];
              },
              { hostHash: host.hash, verify: (tokens) => !tokens[seatId] },
            );
            if (!merged) return bad("Game not found", 404);
            return Response.json({ ok: true });
          }

          if (action === "claimAccount") {
            // The seat token holder proves which account the seat
            // belongs to with their own Supabase JWT (#38). Only a
            // verified binding earns match-result credit; the host
            // cannot name arbitrary accounts into a result.
            const { code, seatToken } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`claim:${clientIp(request)}`, 60, 60 * 1000)) {
              return bad("Too many requests", 429);
            }
            const authHeader = request.headers.get("authorization");
            const jwt = authHeader?.startsWith("Bearer ")
              ? authHeader.slice(7)
              : null;
            if (!jwt) return bad("Unauthorized", 401);
            const { data: userData, error: userErr } =
              await supabase.auth.getUser(jwt);
            if (userErr || !userData.user) return bad("Unauthorized", 401);
            const tokenHash = await tokenHashOf(seatToken);
            if (!tokenHash) return bad("Seat token required", 403);
            const { data: game } = await supabase
              .from("discord_games")
              .select("seat_tokens")
              .eq("code", code)
              .maybeSingle();
            const bound = seatForToken(
              (game as { seat_tokens?: SeatTokens } | null)?.seat_tokens,
              tokenHash,
            );
            if (!bound || bound.entry.role !== "player") {
              return bad("Seat token not bound", 403);
            }
            const seatId = bound.seatId;
            const uid = userData.user.id;
            const merged = await mergeSeatTokens(
              supabase,
              code,
              (tokens) => {
                if (tokens[seatId]?.hash !== tokenHash) return false;
                tokens[seatId] = {
                  ...tokens[seatId],
                  accountId: uid,
                  accountVerified: true,
                };
              },
              {
                verify: (tokens) =>
                  tokens[seatId]?.hash === tokenHash &&
                  tokens[seatId]?.accountVerified === true &&
                  tokens[seatId]?.accountId === uid,
              },
            );
            if (!merged) return bad("Seat token not bound", 403);
            return Response.json({ ok: true });
          }

          if (action === "recordResult") {
            // Host-recorded match result (see game_match_results):
            // first record for code+match wins.
            const { code, hostSecret, result } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }

            if (!result || typeof result !== "object") return bad("Invalid result");
            if (jsonSize(result) > MAX_INTENT_BYTES) return bad("Result too large", 413);
            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            const r = result as Record<string, unknown>;
            const matchNumber = r.match_number;
            if (
              typeof matchNumber !== "number" ||
              !Number.isInteger(matchNumber) ||
              matchNumber < 1 ||
              matchNumber > 10000 ||
              !Array.isArray(r.seats) ||
              r.seats.length < 2 ||
              r.seats.length > 8
            ) {
              return bad("Invalid result");
            }
            // Consistency validation (#53 interim): the result must
            // describe the game actually stored under this code, with
            // seats that were really bound. A guest host can still
            // fabricate its own room end-to-end (that needs
            // authenticated participants / server-authoritative play,
            // a product decision), but it can no longer name arbitrary
            // accounts that never joined, invent a winner outside the
            // seats, or record against a game that never finished.
            const seats = r.seats as Array<Record<string, unknown>>;
            const seatIds = seats.map((seat) => seat.seat_id);
            const accountIds = seats
              .map((seat) => seat.account_id)
              .filter((id): id is string => typeof id === "string" && id.length > 0);
            if (
              seatIds.some((id) => typeof id !== "string" || id.length === 0) ||
              new Set(seatIds).size !== seatIds.length ||
              new Set(accountIds).size !== accountIds.length ||
              typeof r.winner_seat !== "string" ||
              !seatIds.includes(r.winner_seat) ||
              (r.champion_seat !== null &&
                r.champion_seat !== undefined &&
                !seatIds.includes(r.champion_seat as string))
            ) {
              return bad("Invalid result");
            }
            // The host fires recordResult and the won-state update in
            // the same tick, so give the state write a few seconds to
            // land before rejecting (same pattern as the challenge
            // report waiting for this record).
            let gameRow: { state?: Record<string, unknown>; seat_tokens?: SeatTokens } | null =
              null;
            let storedPlayers: Array<Record<string, unknown>> | null = null;
            for (let attempt = 0; attempt < 6; attempt++) {
              const { data } = await supabase
                .from("discord_games")
                .select("state, seat_tokens")
                .eq("code", code)
                .eq("host_secret_hash", host.hash)
                .maybeSingle();
              if (!data) return bad("Game not found", 404);
              const row = data as unknown as {
                state?: Record<string, unknown>;
                seat_tokens?: SeatTokens;
              };
              gameRow = row;
              const st = row.state;
              storedPlayers = Array.isArray(st?.players)
                ? (st.players as Array<Record<string, unknown>>)
                : null;
              if (
                storedPlayers &&
                st?.status === "won" &&
                st?.matchNumber === matchNumber &&
                st?.winnerId === r.winner_seat
              ) {
                break;
              }
              storedPlayers = null;
              if (attempt < 5) {
                await new Promise((resolve) => setTimeout(resolve, 500));
              }
            }
            if (!gameRow || !storedPlayers) {
              return bad("Result does not match game", 409);
            }
            const storedIds = new Set(storedPlayers.map((pl) => pl.id));
            if (seatIds.some((id) => !storedIds.has(id as string))) {
              return bad("Result does not match game", 409);
            }
            // Account credit requires a JWT-verified seat binding
            // (#38), host seat included: the host secret proves the
            // room, not an account. Unverified named accounts are
            // stripped to null instead of rejecting the whole
            // result, so a guest host naming arbitrary accounts
            // records a result that credits nobody.
            const boundTokens: SeatTokens = gameRow.seat_tokens ?? {};
            const cleanSeats = seats.map((seat) => {
              const accountId = seat.account_id;
              const entry = boundTokens[seat.seat_id as string];
              const verified =
                typeof accountId === "string" &&
                accountId.length > 0 &&
                entry?.role === "player" &&
                entry?.accountVerified === true &&
                entry?.accountId === accountId;
              return { ...seat, account_id: verified ? accountId : null };
            });
            // First record for code+match wins. The results primary
            // key includes room_instance_id (defaulted per row), so
            // the old code,match_number upsert conflict target no
            // longer exists (#174); check-then-insert instead, with
            // prior-code rows purged at create.
            const { data: existingResult } = await supabase
              .from("game_match_results")
              .select("code")
              .eq("code", code)
              .eq("match_number", matchNumber)
              .limit(1);
            if (existingResult && existingResult.length > 0) {
              return Response.json({ ok: true, duplicate: true });
            }
            const { error } = await supabase.from("game_match_results").insert({
              code,
              match_number: matchNumber,
              winner_seat: typeof r.winner_seat === "string" ? r.winner_seat : null,
              champion_seat:
                typeof r.champion_seat === "string" ? r.champion_seat : null,
              mode: typeof r.mode === "string" ? r.mode.slice(0, 32) : "standard",
              point_limit:
                typeof r.point_limit === "number" ? r.point_limit : null,
              duration_ms:
                typeof r.duration_ms === "number" ? r.duration_ms : null,
              seats: cleanSeats,
            });
            if (error) throw error;
            return Response.json({ ok: true });
          }

          if (action === "getIntents") {
            const { code, afterId, hostSecret } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }

            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            // Current bindings for the delivery-time recheck (#15)
            // and seat liveness for reclaim (#14), conditioned on
            // the verified room incarnation (#173).
            const { data: gameRow } = await supabase
              .from("discord_games")
              .select("seat_tokens")
              .eq("code", code)
              .eq("host_secret_hash", host.hash)
              .maybeSingle();
            if (!gameRow) return bad("Game not found", 404);
            const tokens: SeatTokens =
              ((gameRow as { seat_tokens?: SeatTokens }).seat_tokens) ?? {};
            const seatLiveness: Record<string, number> = {};
            for (const [seatId, entry] of Object.entries(tokens)) {
              if (entry.role === "player" && typeof entry.seenAt === "number") {
                seatLiveness[seatId] = entry.seenAt;
              }
            }
            const { data, error } = await supabase
              .from("discord_intents")
              .select("id, intent")
              .eq("code", code)
              .gt("id", afterId || 0)
              .order("id", { ascending: true })
              .limit(50);
            if (error) throw error;
            if (!data || data.length === 0) {
              return Response.json({ ok: true, intents: [], seatLiveness });
            }
            // Atomic claim (#172): delete-returning the selected ids.
            // An overlapping host poll deleting the same ids gets
            // only the rows it actually deleted, so each intent is
            // delivered exactly once.
            const ids = data.map((r) => r.id);
            const { data: claimed, error: claimErr } = await supabase
              .from("discord_intents")
              .delete()
              .eq("code", code)
              .in("id", ids)
              .select("id, intent");
            if (claimErr) throw claimErr;
            const rows = (claimed ?? []).sort((a, b) => a.id - b.id);
            // Drop bound intents whose token no longer owns the
            // seat (#15): queued before a reclaim/unbind, they must
            // not execute as the new owner. Unbound join/reclaim
            // rows and self-removeSpectator (binding already
            // revoked at send time) are exempt.
            const deliverable = rows.filter((row) => {
              const intent = row.intent as Record<string, unknown> | null;
              if (!intent || typeof intent !== "object") return false;
              const seatId = intent._seatId;
              if (typeof seatId !== "string") return true;
              if (intent.kind === "removeSpectator") return true;
              return tokens[seatId]?.hash === intent._tokenHash;
            });
            return Response.json({
              ok: true,
              intents: deliverable,
              seatLiveness,
            });
          }

          if (action === "destroy") {
            const { code, hostSecret } = body;
            if (!validCode(code)) return bad("Invalid code");
            if (!rateOk(`host:${clientIp(request)}`, 600, 60 * 1000)) {
              return bad("Too many requests", 429);
            }
            const host = await requireHost(supabase, code, hostSecret);
            if (host instanceof Response) return host;
            const { data: destroyedRows } = await supabase
              .from("discord_games")
              .delete()
              .eq("code", code)
              .eq("host_secret_hash", host.hash)
              .select("code");
            if (!destroyedRows || destroyedRows.length === 0) {
              return bad("Game not found", 404);
            }
            await supabase.from("discord_intents").delete().eq("code", code);
            // Scoped to guest listings (#54/#164).
            await supabase
              .from("public_matches")
              .delete()
              .eq("game_id", code)
              .is("host_id", null);
            return Response.json({ ok: true });
          }

          return Response.json({ ok: false, error: "Unknown action" }, { status: 400 });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return Response.json({ ok: false, error: msg }, { status: 500 });
        }
      },
    },
  },
});
