import { redactStateForViewer } from "./redactState";
import {
  ensureRoomSession,
  loadRehostToken,
  memberTokenHash,
  newMemberToken,
  roomClient,
  roomRpc,
  saveRehostToken,
  type RoomRpcResult,
} from "./roomClient";
import { isDiscordActivity } from "@/discord/detection";
import { loadReentryCode, saveReentryCode } from "./reentry";
import { loadIdentity } from "./persistence";
import type { ChatChannel, ChatMessage, GameState } from "./types";
import { secureNumericCode } from "@/lib/secureId";

import { generateReentryCode, markDisconnected, markReconnected } from "./engine";
import {
  applyIntent,
  applyRemoteIntent,
  gateRemoteIntent,
  isPlausibleGameState,
  matchResultSeats,
  reclaimAckOf,
  type Intent,
} from "./intents";

export {
  MAX_SPECTATORS,
  applyIntent,
  applyRemoteIntent,
  gateRemoteIntent,
  isPlausibleGameState,
  matchResultSeats,
  reclaimAckOf,
  remoteIntentRateOk,
  stripReentryCodes,
  waitForReclaimAck,
  waitForSeat,
  type Intent,
  type ReclaimAck,
  type RemoteIntentOptions,
} from "./intents";

/**
 * Supabase Realtime multiplayer (replaces PeerJS P2P).
 *
 * Architecture (same as P2P, different transport):
 * - Host owns the authoritative GameState. Only the host mutates it.
 * - Joiners send named intents to the host via Realtime Broadcast;
 *   the host applies them and broadcasts the new state.
 * - Private channels (hidden-cards fix 2026-12-12): intents on
 *   `game:<code>:intents` (members publish, only host receives),
 *   redacted state per seat on `game:<code>:state:<seat_id>` (only
 *   that seat receives), spectator view on
 *   `game:<code>:state:spectators`. Membership and topic rights are
 *   enforced by realtime.messages RLS; see roomClient.ts and
 *   supabase/migrations/20261212040000_private_rooms.sql.
 */

export type PeerSession = {
  meId: string;
  code: string;
  isHost: boolean;
  /** Server room instance id, when the transport provides one
   *  (2026-12-25 #179). */
  roomInstanceId?: string | null;
  /** Host sessions only: the member token whose hash is stored on the
   *  host's game_room_members row. Proof of hosting for the public
   *  listing (the room's host_uid is an anonymous transport identity,
   *  never the host's account id, so account-id comparison cannot
   *  prove hosting; Ronya bug report 2026-12-20). */
  memberToken?: string;
  /** Server-authoritative relay session: the object runs the engine,
   *  so the host client must not tick bots/timers locally and every
   *  intent, host included, goes over the wire. Chat is a separate
   *  stream and never rides in state. */
  isRelay?: boolean;
  subscribeChat?: (cb: (messages: ChatMessage[]) => void) => () => void;
  getChat?: () => ChatMessage[];
  sendChat?: (channel: ChatChannel, text: string) => void;
  subscribe: (cb: (s: GameState) => void) => () => void;
  getState: () => GameState | null;
  setState: (mutator: (s: GameState) => GameState) => void;
  sendIntent: (intent: Intent) => void;
  connectionCount: () => number;
  reconnect: () => void;
  isConnected: () => boolean;
  destroy: () => void;
};

const PING_INTERVAL_MS = 2500;
const PING_TIMEOUT_MS = 6000;
const BROADCAST_MIN_INTERVAL_MS = 50;

function fourDigitCode(): string {
  return secureNumericCode(4);
}

const intentsTopic = (code: string) => `game:${code}:intents`;
const seatTopic = (code: string, seatId: string) => `game:${code}:state:${seatId}`;
const spectatorsTopic = (code: string) => `game:${code}:state:spectators`;

type RoomChannel = ReturnType<ReturnType<typeof roomClient>["channel"]>;

function privateChannel(topic: string): RoomChannel {
  return roomClient().channel(topic, {
    config: {
      private: true,
      broadcast: { ack: true, self: false },
      presence: { enabled: false },
    },
  });
}

/** Publish on a topic we do not subscribe to (host state topics,
 *  joiner intents). REST broadcast is authorized by the same
 *  realtime.messages INSERT policy as websocket broadcast. */
function publish(topic: string, event: string, payload: unknown): void {
  const channel = privateChannel(topic);
  void channel
    .httpSend(event, payload)
    .catch(() => {})
    .finally(() => {
      void roomClient().removeChannel(channel).catch(() => {});
    });
}

// ===== Server-recorded match results =====
// At the win transition the host records the decided match in
// game_match_results (host-only RPC). reportMatchForChallenges then
// derives wins/rewards from that record instead of each reporter's
// payload. The host client is still the authority for gameplay, so a
// modified host can forge a record for its own room; closing that
// needs the server-authoritative relay (design doc Option B).
/** Bind this seat to the signed-in account server-side (#19). The
 *  call rides the account session (auth.uid() is the proof) and
 *  names the member token hash, so the server only stamps the
 *  account onto the seat that token owns. Guests and anonymous
 *  sessions are skipped; failure is silent because the seat still
 *  plays, it just earns no account rewards until a claim lands. */
async function claimSeatAccount(
  code: string,
  memberToken: string,
  seatId: string,
): Promise<void> {
  try {
    const { supabase } = await import("@/integrations/supabase/client");
    const { data } = await supabase.auth.getSession();
    const user = data.session?.user;
    if (!user || user.is_anonymous) return;
    // New RPC, not yet in the generated Database types.
    const rpc = supabase.rpc as unknown as (
      fn: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>;
    await rpc("claim_seat_account", {
      p_code: code,
      p_token_hash: await memberTokenHash(memberToken),
      p_seat_id: seatId,
    });
  } catch {
    /* best-effort; retried on the next membership check */
  }
}

async function recordMatchResult(
  code: string,
  state: GameState,
  durationMs: number | null,
): Promise<void> {
  try {
    // Verified seat accounts from the server (#19). If the lookup
    // fails, record with no account ids rather than trusting the
    // claimed ids in state.
    let verified: Record<string, string | null> = {};
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await roomRpc("host_seat_accounts", { p_code: code });
        if (res.ok && res.seats) {
          verified = res.seats;
          break;
        }
      } catch {
        /* retry once below */
      }
    }
    await roomRpc("record_match_result", {
      p_code: code,
      p_match_number: state.matchNumber,
      p_winner_seat: state.winnerId,
      p_champion_seat: state.championId ?? null,
      p_mode: state.mode,
      p_point_limit: state.mode === "tournament" ? (state.pointLimit ?? null) : null,
      p_duration_ms: durationMs,
      p_seats: matchResultSeats(state, undefined, verified),
    });
  } catch {
    /* recording must never break the win screen */
  }
}

export async function hostGame(
  initialState: GameState,
  hostId: string,
): Promise<PeerSession> {
  // In Discord Activity, use REST polling (WebSockets blocked in iframe)
  if (isDiscordActivity()) {
    const { hostGamePolling } = await import("./discordPolling");
    return hostGamePolling(initialState, hostId);
  }
  // Server-authoritative relay first (2026-12-24). Null means relay
  // disabled or refused; the legacy host transport below is the
  // rollback path and finishes rooms it created.
  const { hostRelayGame } = await import("./relaySession");
  const relay = await hostRelayGame(initialState, hostId).catch(() => null);
  if (relay) return relay;
  await ensureRoomSession();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = fourDigitCode();
    try {
      return await tryHost(code, initialState, hostId);
    } catch (err) {
      if (attempt === 7) throw err;
      // Code taken or transient failure: try a different code
    }
  }
  throw new Error("Failed to host game");
}

export async function rehostGame(
  code: string,
  initialState: GameState,
  hostId: string,
): Promise<PeerSession> {
  if (isDiscordActivity()) {
    const { hostGamePolling } = await import("./discordPolling");
    return hostGamePolling(initialState, hostId);
  }
  const { rehostRelayGame } = await import("./relaySession");
  const relay = await rehostRelayGame(code, hostId).catch(() => null);
  if (relay) return relay;
  await ensureRoomSession();
  return tryHost(code, initialState, hostId, true);
}

type MemberInfo = { role: string; seatId: string | null };

async function tryHost(
  code: string,
  initialState: GameState,
  hostId: string,
  isRehost = false,
): Promise<PeerSession> {
  const memberToken = newMemberToken();
  const tokenHash = await memberTokenHash(memberToken);
  // Rehost token (audit decision 14): a fresh token is minted on
  // every host entry and only its hash goes to the server. On a
  // rehost from a new session, the stored token proves this browser
  // hosted the room; the server rotates it so the presented token
  // cannot be replayed. Silence alone still never transfers a room.
  const nextRehostToken = newMemberToken();
  const nextRehostHash = await memberTokenHash(nextRehostToken);
  let created: RoomRpcResult | null = null;
  if (isRehost) {
    const stored = loadRehostToken(code);
    if (stored) {
      const resumed: RoomRpcResult = await roomRpc("rehost_game_room", {
        p_code: code,
        p_host_seat: hostId,
        p_token_hash: tokenHash,
        // Raw token, digested server-side (#49): presenting the
        // stored hash made the hash itself a bearer credential.
        p_rehost_token_hash: stored,
        p_new_rehost_token_hash: nextRehostHash,
      });
      if (resumed.ok) {
        created = resumed;
      } else if (resumed.reason !== "not_found") {
        throw new Error(
          resumed.reason === "taken"
            ? "Room code taken"
            : "Could not create the room. Try again.",
        );
      }
      // not_found: the room expired or was cleaned up, so fall
      // through and create it fresh under the same code.
    }
  }
  if (!created) {
    created = await roomRpc("create_game_room", {
      p_code: code,
      p_host_seat: hostId,
      p_token_hash: tokenHash,
      p_rehost_token_hash: nextRehostHash,
    });
  }
  if (!created.ok) {
    throw new Error(
      created.reason === "taken"
        ? "Room code taken"
        : "Could not create the room. Try again.",
    );
  }
  saveRehostToken(code, nextRehostToken);
  // Stamp the host seat with the verified account (#19), if signed in.
  void claimSeatAccount(code, memberToken, hostId);

  const listeners = new Set<(s: GameState) => void>();
  let state: GameState = { ...initialState, id: code };
  const lastSeen = new Map<string, number>();
  // Member token hash -> bound seat, learned on bind/lookup so intent
  // sender checks do not hit the database per intent. Entries expire
  // (2026-12-18 audit #20): a seat reclaimed by another member or a
  // rotated token must not keep acting from a stale cache entry, and
  // binds invalidate other entries for the seat immediately.
  const memberByTokenHash = new Map<string, MemberInfo & { cachedAt: number }>();
  // Short TTL (2026-12-25 #83): a rotated/deleted member token must
  // stop acting as its seat quickly; 10s bounds that window while
  // still absorbing per-intent lookups during play.
  const MEMBER_CACHE_TTL_MS = 10_000;
  // Unknown-token negative cache + lookup budget (#19): rotating
  // random tokens must not force unbounded RPC lookups.
  const unknownTokenHashes = new Map<string, number>();
  let lookupWindowStart = 0;
  let lookupsInWindow = 0;
  let lastLookupAt = 0;
  // In-flight lookups deduped by hash, and invalidation tombstones
  // (#152): a lookup that started before its seat was rebound must
  // not repopulate the cache with the revoked binding.
  const inflightLookups = new Map<
    string,
    Promise<(MemberInfo & { hash: string }) | null>
  >();
  const invalidatedHashes = new Map<string, number>();
  const seatInvalidatedAt = new Map<string, { at: number; keepHash: string }>();
  // One seat bind at a time per member token (#18).
  const pendingBindHashes = new Set<string>();
  function invalidateSeatCache(seatId: string, keepHash: string) {
    const now = Date.now();
    seatInvalidatedAt.set(seatId, { at: now, keepHash });
    for (const [hash, info] of memberByTokenHash) {
      if (info.seatId === seatId && hash !== keepHash) {
        memberByTokenHash.delete(hash);
        invalidatedHashes.set(hash, now);
      }
    }
    invalidatedHashes.delete(keepHash);
    if (invalidatedHashes.size > 512) {
      for (const [h, at] of invalidatedHashes) {
        if (now - at > 60_000) invalidatedHashes.delete(h);
      }
    }
  }
  let destroyed = false;
  let playingStartedAt: number | null =
    state.status === "playing" ? Date.now() : null;
  let recordedMatchKey: string | null = null;

  let dirty = false;
  let lastBroadcastAt = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  // Host publishes over subscribed websocket channels (the host may
  // subscribe to state topics; it already holds the full state).
  // REST httpSend is only the fallback while a channel is joining.
  const stateChannels = new Map<
    string,
    { channel: RoomChannel; subscribed: boolean }
  >();
  function publishState(topic: string, payloadState: GameState) {
    let entry = stateChannels.get(topic);
    if (!entry) {
      const channel = privateChannel(topic);
      entry = { channel, subscribed: false };
      stateChannels.set(topic, entry);
      channel.subscribe((status) => {
        if (entry) entry.subscribed = status === "SUBSCRIBED";
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          stateChannels.delete(topic);
          void roomClient().removeChannel(channel).catch(() => {});
        }
      });
    }
    if (entry.subscribed) {
      void entry.channel
        .send({ type: "broadcast", event: "state", payload: { state: payloadState } })
        .catch(() => {});
    } else {
      void entry.channel
        .httpSend("state", { state: payloadState })
        .catch(() => {});
    }
  }

  function sendStateNow() {
    dirty = false;
    lastBroadcastAt = Date.now();
    if (destroyed) return;
    // Per-recipient redacted copies: each seated human gets their own
    // cards and everyone else's hidden; spectators and pending
    // joiners get the null-viewer copy. The host's own seat needs no
    // copy (local authoritative state).
    for (const p of state.players) {
      if (p.isBot || p.id === hostId) continue;
      publishSeatState(p.id);
    }
    publishState(spectatorsTopic(code), redactStateForViewer(state, null));
  }

  /** A seat's private copy: redacted for that viewer, plus the seat's
   *  own current reentry code (2026-12-18 audit #21). The bound member
   *  already proved/chose that code; carrying it here is how a rotated
   *  code reaches its owner and nobody else. The spectator copy never
   *  carries codes (redactStateForViewer strips them all). */
  function publishSeatState(seatId: string) {
    const copy = redactStateForViewer(state, seatId);
    const authoritative = state.players.find((p) => p.id === seatId);
    if (authoritative?.reentryCode) {
      copy.players = copy.players.map((p) =>
        p.id === seatId ? { ...p, reentryCode: authoritative.reentryCode } : p,
      );
    }
    publishState(seatTopic(code, seatId), copy);
  }

  function broadcast() {
    dirty = true;
    if (flushTimer) return;
    const since = Date.now() - lastBroadcastAt;
    if (since >= BROADCAST_MIN_INTERVAL_MS) {
      sendStateNow();
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (dirty) sendStateNow();
    }, BROADCAST_MIN_INTERVAL_MS - since);
  }

  function notifyLocal() {
    for (const cb of listeners) cb(state);
  }

  function applyAndBroadcast(mutator: (s: GameState) => GameState) {
    const prev = state;
    const next = mutator(state);
    if (next === state) return;
    state = next;
    if (next.status === "playing" && prev.status !== "playing") {
      playingStartedAt = Date.now();
    }
    if (next.status === "won" && prev.status !== "won" && next.winnerId) {
      const key = `${code}:${next.matchNumber}`;
      if (recordedMatchKey !== key) {
        recordedMatchKey = key;
        void recordMatchResult(
          code,
          next,
          playingStartedAt ? Date.now() - playingStartedAt : null,
        );
      }
    }
    notifyLocal();
    broadcast();
  }

  function touch(playerId: string) {
    lastSeen.set(playerId, Date.now());
  }

  const livenessTimer = setInterval(() => {
    if (destroyed) return;
    const now = Date.now();
    for (const [pid, ts] of lastSeen) {
      if (now - ts > PING_TIMEOUT_MS) {
        applyAndBroadcast((s) => markDisconnected(s, pid));
      }
    }
  }, 1000);

  // Room heartbeat: keeps the room row alive while the host is
  // present. Silence never transfers the room; only the rehost
  // token resumes it from a new session.
  const heartbeatTimer = setInterval(() => {
    if (!destroyed) void roomRpc("touch_game_room", { p_code: code }).catch(() => {});
  }, 60_000);

  async function resolveMember(
    token: unknown,
  ): Promise<(MemberInfo & { hash: string }) | null> {
    if (typeof token !== "string" || token.length < 16 || token.length > 128) {
      return null;
    }
    const hash = await memberTokenHash(token);
    const now = Date.now();
    const cached = memberByTokenHash.get(hash);
    if (cached && now - cached.cachedAt < MEMBER_CACHE_TTL_MS) {
      return { role: cached.role, seatId: cached.seatId, hash };
    }
    if (cached) memberByTokenHash.delete(hash);
    const inflight = inflightLookups.get(hash);
    if (inflight) return inflight;
    const lookup = resolveMemberUncached(hash, now);
    inflightLookups.set(hash, lookup);
    try {
      return await lookup;
    } finally {
      inflightLookups.delete(hash);
    }
  }

  async function resolveMemberUncached(
    hash: string,
    now: number,
  ): Promise<(MemberInfo & { hash: string }) | null> {
    // Negative cache + per-room lookup budget (#19): hello/ping/intent
    // floods with rotating tokens stop at the host, not the database.
    const unknownUntil = unknownTokenHashes.get(hash);
    if (unknownUntil && unknownUntil > now) return null;
    if (now - lookupWindowStart >= 60_000) {
      lookupWindowStart = now;
      lookupsInWindow = 0;
    }
    // Shared budget with a drip (#52): invalid-token floods can fill
    // the per-minute budget, but one lookup every 250ms still gets
    // through, so a legitimate joiner retrying hello/membership
    // polls is delayed seconds at worst instead of a full minute.
    if (lookupsInWindow >= 60 && now - lastLookupAt < 250) return null;
    lookupsInWindow++;
    lastLookupAt = now;
    try {
      const res = await roomRpc("lookup_room_member", {
        p_code: code,
        p_token_hash: hash,
      });
      if (!res.ok || !res.role) {
        unknownTokenHashes.set(hash, now + 30_000);
        if (unknownTokenHashes.size > 512) {
          for (const [h, until] of unknownTokenHashes) {
            if (until <= now) unknownTokenHashes.delete(h);
          }
        }
        return null;
      }
      const info: MemberInfo = { role: res.role, seatId: res.seat_id ?? null };
      // Tombstone check (#152): if this hash was invalidated while
      // the lookup was in flight, the result may predate the rebind;
      // refuse it instead of resurrecting the revoked seat binding.
      const invalidatedAt = invalidatedHashes.get(hash);
      const seatInv = info.seatId ? seatInvalidatedAt.get(info.seatId) : undefined;
      if (
        info.seatId &&
        ((invalidatedAt !== undefined && invalidatedAt >= now) ||
          (seatInv && seatInv.at >= now && seatInv.keepHash !== hash))
      ) {
        return null;
      }
      memberByTokenHash.set(hash, { ...info, cachedAt: Date.now() });
      return { ...info, hash };
    } catch {
      return null;
    }
  }

  /** Sender binding: an intent may only act as the seat its member
   *  token owns. addPlayer/reclaimSeat are the two intents a pending
   *  (unbound) member may send; they bind the seat on acceptance. */
  async function handleRemoteIntent(
    intent: Intent,
    token: unknown,
  ): Promise<void> {
    if (destroyed || !intent || !intent.kind) return;
    if (!gateRemoteIntent(state, intent)) return;
    const member = await resolveMember(token);
    if (!member || destroyed) return;
    const i = intent as unknown as Record<string, unknown>;
    const actorId =
      (typeof i.playerId === "string" && i.playerId) ||
      (typeof i.viewerId === "string" && i.viewerId) ||
      null;

    if (intent.kind === "addPlayer") {
      if (member.seatId && member.seatId !== intent.player.id) return;
      // A spectator membership never converts into a seat (#47); the
      // join flow rejoins as pending to take a seat.
      if (member.role === "spectator") return;
      // One seat per member (2026-12-25 #18): reserve the token
      // synchronously before seating, so a concurrent addPlayer or
      // reclaimSeat under the same token cannot seat a second
      // player while bind_game_seat is in flight.
      if (pendingBindHashes.has(member.hash)) return;
      pendingBindHashes.add(member.hash);
      try {
      // Bind only a seat this intent actually created (2026-12-18
      // audit #5): a rejected addPlayer naming an existing seat must
      // not bind the sender's token to that seat.
      const wasSeated = state.players.some((p) => p.id === intent.player.id);
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, { senderKey: member.hash }),
      );
      const seated = state.players.find((p) => p.id === intent.player.id);
      if (seated && !wasSeated && typeof token === "string") {
        const hash = member.hash;
        const bound = await roomRpc("bind_game_seat", {
          p_code: code,
          p_token_hash: hash,
          p_seat_id: seated.id,
          // Claimed account ids are never stored (#19); the seat
          // owner stamps the verified account via claim_seat_account.
          p_account_id: null,
        }).catch(() => null);
        if (!bound?.ok) {
          // Roll back the seat this intent created (#18): a failed
          // bind must not leave an orphan seat blocking the room.
          applyAndBroadcast((st) => ({
            ...st,
            players: st.players.filter((pl) => pl.id !== seated.id),
          }));
        } else {
          invalidateSeatCache(seated.id, hash);
          memberByTokenHash.set(hash, {
            role: "player",
            seatId: seated.id,
            cachedAt: Date.now(),
          });
          // First snapshot on the seat topic right away.
          publishSeatState(seated.id);
        }
      }
      } finally {
        pendingBindHashes.delete(member.hash);
      }
      return;
    }

    if (intent.kind === "reclaimSeat") {
      // A sender already bound to a seat never reclaims (#6): that
      // path reset the failure budget and steals other seats.
      if ((member.role === "player" || member.role === "host") && member.seatId) {
        return;
      }
      if (pendingBindHashes.has(member.hash)) return;
      pendingBindHashes.add(member.hash);
      try {
      const before = reclaimAckOf(state);
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, {
          senderKey: member.hash,
          // Rotation happens below, only after the seat bind lands,
          // so a failed bind never strands the owner on a dead code.
          rotateReentry: false,
          seatConnected: (playerId) => {
            // The host seat acts locally and has no lastSeen entry
            // (2026-12-25 #17): it is connected by definition while
            // this host process is applying intents.
            if (playerId === hostId) return true;
            const seat = s.players.find((p) => p.id === playerId);
            if (!seat || seat.disconnectedAt) return false;
            const seen = lastSeen.get(playerId);
            return seen !== undefined && Date.now() - seen < 20_000;
          },
        }),
      );
      const ack = reclaimAckOf(state);
      if (ack && ack.requestId === intent.requestId && ack !== before) {
        if (typeof token === "string") {
          const hash = member.hash;
          const bound = await roomRpc("bind_game_seat", {
            p_code: code,
            p_token_hash: hash,
            p_seat_id: ack.playerId,
            p_account_id: null,
          }).catch(() => null);
          if (bound?.ok) {
            invalidateSeatCache(ack.playerId, hash);
            memberByTokenHash.set(hash, {
              role: "player",
              seatId: ack.playerId,
              cachedAt: Date.now(),
            });
            // Single-use reentry code (#21): rotate now that the new
            // owner is bound; the fresh code rides only their private
            // seat copy, and the spent code stops working.
            applyAndBroadcast((s) => ({
              ...s,
              players: s.players.map((p) =>
                p.id === ack.playerId
                  ? {
                      ...p,
                      reentryCode: generateReentryCode(
                        s.players
                          .filter((x) => x.id !== ack.playerId)
                          .map((x) => x.reentryCode ?? ""),
                      ),
                    }
                  : p,
              ),
            }));
            publishSeatState(ack.playerId);
          }
        }
      }
      } finally {
        pendingBindHashes.delete(member.hash);
      }
      return;
    }

    if (intent.kind === "addSpectator") {
      if (member.role !== "spectator" || member.seatId !== intent.spectator.id) {
        return;
      }
      // A remote spectator's claimed account id is unverified (#19).
      const specIntent: Intent = {
        ...intent,
        spectator: { ...intent.spectator, accountId: null },
      };
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, specIntent, { senderKey: member.hash }),
      );
      return;
    }
    if (intent.kind === "removeSpectator") {
      if (member.role !== "spectator" || member.seatId !== intent.spectatorId) return;
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, { senderKey: member.hash }),
      );
      return;
    }
    if (intent.kind === "chat") {
      if (member.seatId !== intent.message.authorId) return;
      // Role must match the identity claimed (#47): a spectator
      // membership bound to a seat id chats only as a spectator,
      // never as that seated player.
      const authorIsPlayer = state.players.some(
        (p) => p.id === intent.message.authorId,
      );
      if (authorIsPlayer && member.role !== "player" && member.role !== "host") return;
      if (!authorIsPlayer && member.role !== "spectator") return;
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, { senderKey: member.hash }),
      );
      return;
    }

    // Everything else is a seated-player intent: the actor named in
    // the payload must be the seat the sender token owns, and the
    // membership must actually be a player/host (#47).
    if (member.role !== "player" && member.role !== "host") return;
    if (!actorId || member.seatId !== actorId) return;
    if (state.players.some((p) => p.id === actorId && !p.isBot)) {
      touch(actorId);
    }
    applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, { senderKey: member.hash }),
      );
  }

  const intentsChannel = privateChannel(intentsTopic(code));
  intentsChannel.on("broadcast", { event: "intent" }, ({ payload }) => {
    void handleRemoteIntent(payload?.intent as Intent, payload?.memberToken);
  });

  // Hello: a member asking for the current snapshot. The token binds
  // liveness/reconnect to the sender's own seat; the reply is the
  // normal per-seat broadcast, throttled like before.
  let lastHelloReplyAt = 0;
  let helloReplyTimer: ReturnType<typeof setTimeout> | null = null;
  function replyToHello() {
    const wait = 250 - (Date.now() - lastHelloReplyAt);
    if (wait <= 0) {
      lastHelloReplyAt = Date.now();
      sendStateNow();
      return;
    }
    if (helloReplyTimer) return;
    helloReplyTimer = setTimeout(() => {
      helloReplyTimer = null;
      lastHelloReplyAt = Date.now();
      if (!destroyed) sendStateNow();
    }, wait);
  }
  intentsChannel.on("broadcast", { event: "hello" }, ({ payload }) => {
    void (async () => {
      if (destroyed) return;
      const member = await resolveMember(payload?.memberToken);
      if (!member) return;
      if (member.seatId && member.role === "player") {
        const seatedPlayer = state.players.find(
          (p) => p.id === member.seatId && !p.isBot,
        );
        if (seatedPlayer) {
          touch(seatedPlayer.id);
          if (seatedPlayer.disconnectedAt || seatedPlayer.freeCards) {
            applyAndBroadcast((s) => markReconnected(s, seatedPlayer.id));
          }
        }
      } else if (member.role === "spectator" && member.seatId) {
        applyAndBroadcast((s) =>
          applyIntent(s, {
            kind: "addSpectator",
            spectator: {
              id: member.seatId as string,
              name:
                typeof payload?.name === "string" ? payload.name : "Spectator",
            },
          }),
        );
      }
      replyToHello();
    })();
  });
  intentsChannel.on("broadcast", { event: "ping" }, ({ payload }) => {
    void (async () => {
      if (destroyed) return;
      const member = await resolveMember(payload?.memberToken);
      if (member?.seatId && member.role === "player") touch(member.seatId);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Connection timed out. Try again.")),
      10000,
    );
    intentsChannel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        clearTimeout(timer);
        resolve();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        clearTimeout(timer);
        reject(new Error(`Failed to host: ${status}`));
      }
    });
  }).catch(async (err) => {
    destroyed = true;
    clearInterval(livenessTimer);
    clearInterval(heartbeatTimer);
    await roomClient().removeChannel(intentsChannel).catch(() => {});
    await roomRpc("close_game_room", { p_code: code }).catch(() => null);
    throw err;
  });

  const session: PeerSession = {
    meId: hostId,
    code,
    isHost: true,
    roomInstanceId: created.instance_id ?? null,
    memberToken,
    subscribe: (cb) => {
      listeners.add(cb);
      cb(state);
      return () => listeners.delete(cb);
    },
    getState: () => state,
    setState: (mutator) => applyAndBroadcast(mutator),
    sendIntent: (intent) => applyAndBroadcast((s) => applyIntent(s, intent)),
    connectionCount: () => 1,
    reconnect: () => {},
    isConnected: () => !destroyed,
    destroy: () => {
      destroyed = true;
      clearInterval(livenessTimer);
      clearInterval(heartbeatTimer);
      if (flushTimer) clearTimeout(flushTimer);
      if (helloReplyTimer) clearTimeout(helloReplyTimer);
      void roomClient().removeChannel(intentsChannel).catch(() => {});
      for (const { channel } of stateChannels.values()) {
        void roomClient().removeChannel(channel).catch(() => {});
      }
      stateChannels.clear();
      void roomRpc("close_game_room", { p_code: code }).catch(() => null);
      listeners.clear();
    },
  };
  return session;
}

export async function joinGame(
  code: string,
  myId: string,
  opts: { asSpectator?: boolean } = {},
): Promise<PeerSession> {
  // In Discord Activity, use REST polling (WebSockets blocked in iframe)
  if (isDiscordActivity()) {
    const { joinGamePolling } = await import("./discordPolling");
    return joinGamePolling(code, myId, myId);
  }
  // Cross-play: a Discord-hosted room lives in the polling store.
  // The unauthenticated get returns the spectator-redacted view; its
  // existence is all we need to pick the transport.
  try {
    const res = await fetch("/api/discord/game", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get", code }),
    });
    const json = await res.json();
    if (json.ok && json.state) {
      const { joinGamePolling } = await import("./discordPolling");
      return joinGamePolling(code, myId, myId, {
        asSpectator: opts.asSpectator ?? false,
      });
    }
  } catch {
    /* not a Discord game, use private Realtime */
  }
  const { joinRelayGame } = await import("./relaySession");
  const relay = await joinRelayGame(code, myId, opts).catch(() => null);
  if (relay) return relay;
  await ensureRoomSession();
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await tryJoinOnce(code, myId, opts.asSpectator ?? false);
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw lastErr ?? new Error("Failed to join game");
}

function tryJoinOnce(
  code: string,
  myId: string,
  asSpectator: boolean,
): Promise<PeerSession> {
  return new Promise((resolve, reject) => {
    void (async () => {
      const memberToken = newMemberToken();
      const tokenHash = await memberTokenHash(memberToken);
      const joined: RoomRpcResult = await roomRpc("join_game_room", {
        p_code: code,
        p_role: asSpectator ? "spectator" : "pending",
        p_seat_id: asSpectator ? myId : null,
        p_token_hash: tokenHash,
      });
      if (!joined.ok) {
        throw new Error(
          joined.reason === "spectators_full"
            ? "This room already has the maximum number of viewers"
            : "Could not connect. Check the code.",
        );
      }

      let state: GameState | null = null;
      let seatStateReceived = false;
      let boundSeatId: string | null =
        joined.role === "player" || joined.role === "host"
          ? (joined.seat_id ?? null)
          : null;
      let pendingReclaimRequestId: string | null = null;
      const listeners = new Set<(s: GameState) => void>();
      const channels: RoomChannel[] = [];
      let destroyed = false;
      let settled = false;

      function notify() {
        if (state) for (const cb of listeners) cb(state);
      }

      function sendHello() {
        if (destroyed) return;
        publish(intentsTopic(code), "hello", { memberToken, name: "" });
      }

      const session: PeerSession = {
        meId: myId,
        code,
        isHost: false,
        roomInstanceId: joined.instance_id ?? null,
        subscribe: (cb) => {
          listeners.add(cb);
          if (state) cb(state);
          return () => listeners.delete(cb);
        },
        getState: () => state,
        setState: (mutator) => {
          if (!state) return;
          state = mutator(state);
          notify();
        },
        sendIntent: (intent) => {
          if (destroyed) return;
          if (intent.kind === "reclaimSeat") {
            pendingReclaimRequestId = intent.requestId;
          }
          publish(intentsTopic(code), "intent", { intent, memberToken });
          if (intent.kind === "addPlayer" || intent.kind === "reclaimSeat") {
            startMembershipPoll();
          }
          if (intent.kind === "identifyPlayer") {
            // Just logged in inside the room: stamp the verified
            // account onto the already-bound seat (#19).
            void claimSeatAccount(code, memberToken, intent.playerId);
          }
        },
        connectionCount: () => 1,
        reconnect: () => {
          if (destroyed) return;
          sendHello();
          void checkMembership();
        },
        isConnected: () => !destroyed,
        destroy: () => {
          destroyed = true;
          clearInterval(pingTimer);
          if (helloTimer) clearInterval(helloTimer);
          if (membershipTimer) clearInterval(membershipTimer);
          if (asSpectator) {
            publish(intentsTopic(code), "intent", {
              intent: { kind: "removeSpectator", spectatorId: myId },
              memberToken,
            });
          }
          for (const ch of channels) {
            void roomClient().removeChannel(ch).catch(() => {});
          }
          listeners.clear();
        },
      };

      function acceptState(newState: GameState, fromSeatTopic: boolean) {
        if (destroyed) return;
        if (!isPlausibleGameState(newState, code)) return;
        // Once our own seat copy is flowing, the spectator copy would
        // only hide our own cards; ignore it from then on.
        if (seatStateReceived && !fromSeatTopic) return;
        if (fromSeatTopic) seatStateReceived = true;
        // Our private seat copy carries our seat's current reentry
        // code (#21 rotation delivery). Persist it so the next
        // reclaim uses the live code, not a spent one.
        if (fromSeatTopic) {
          const ownId = boundSeatId ?? myId;
          const own = newState.players.find((p) => p.id === ownId);
          if (
            own?.reentryCode &&
            /^\d{4}$/.test(own.reentryCode) &&
            loadReentryCode(code) !== own.reentryCode &&
            // Never resurrect a cleared credential after sign-out
            // (2026-12-25 #53): only persist while this browser
            // still holds a stored identity for the room.
            loadIdentity(code) !== null
          ) {
            saveReentryCode(code, own.reentryCode, joined.instance_id ?? null);
          }
        }
        state = newState;
        notify();
        if (!settled) {
          settled = true;
          if (helloTimer) clearInterval(helloTimer);
          resolve(session);
        }
      }

      function subscribeTopic(topic: string, fromSeatTopic: boolean) {
        const channel = privateChannel(topic);
        channels.push(channel);
        channel.on("broadcast", { event: "state" }, ({ payload }) => {
          acceptState(payload?.state as GameState, fromSeatTopic);
        });
        channel.subscribe((status) => {
          if (status === "SUBSCRIBED") {
            sendHello();
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            // Denied topics retry forever inside realtime-js; drop the
            // channel so a stale binding cannot spam joins.
            void roomClient().removeChannel(channel).catch(() => {});
          }
        });
        return channel;
      }

      // Everyone starts on the spectator view (redacted). A bound
      // seat adds its own topic; a pending joiner adds it once the
      // host binds their seat.
      subscribeTopic(spectatorsTopic(code), false);
      if (boundSeatId) {
        subscribeTopic(seatTopic(code, boundSeatId), true);
        void claimSeatAccount(code, memberToken, boundSeatId);
      }

      const pingTimer = setInterval(() => {
        if (destroyed || asSpectator) return;
        publish(intentsTopic(code), "ping", { memberToken });
      }, PING_INTERVAL_MS);

      let helloTimer: ReturnType<typeof setInterval> | null = setInterval(
        () => {
          if (!settled) sendHello();
        },
        2500,
      );
      sendHello();

      let membershipTimer: ReturnType<typeof setInterval> | null = null;
      async function checkMembership(): Promise<void> {
        if (destroyed || asSpectator) return;
        try {
          const res = await roomRpc("my_room_membership", { p_code: code });
          if (!res.ok || !res.seat_id || res.seat_id === boundSeatId) return;
          boundSeatId = res.seat_id;
          void claimSeatAccount(code, memberToken, boundSeatId);
          subscribeTopic(seatTopic(code, boundSeatId), true);
          sendHello();
          // A reclaim the host accepted is proven by this binding.
          // Synthesize the ack the join flow waits for, from the
          // public seat record in the spectator view.
          if (pendingReclaimRequestId && state) {
            const seat = state.players.find((p) => p.id === boundSeatId);
            if (seat) {
              state = {
                ...state,
                reclaimAck: {
                  requestId: pendingReclaimRequestId,
                  playerId: seat.id,
                  name: seat.name,
                  seat: seat.seat ?? 1,
                  at: Date.now(),
                },
              } as GameState;
              pendingReclaimRequestId = null;
              notify();
            }
          }
          if (membershipTimer) {
            clearInterval(membershipTimer);
            membershipTimer = null;
          }
        } catch {
          /* membership poll is best-effort; hello retries continue */
        }
      }
      function startMembershipPoll() {
        if (membershipTimer || destroyed) return;
        let polls = 0;
        membershipTimer = setInterval(() => {
          polls++;
          if (polls > 120 && membershipTimer) {
            clearInterval(membershipTimer);
            membershipTimer = null;
            return;
          }
          void checkMembership();
        }, 1000);
        void checkMembership();
      }
      // Reconnect with a bound seat that is not myId (probe reclaim
      // sessions adopt the seat on the next join) still needs the
      // seat topic, handled above via boundSeatId.

      setTimeout(() => {
        if (!settled) {
          settled = true;
          destroyed = true;
          clearInterval(pingTimer);
          if (helloTimer) clearInterval(helloTimer);
          if (membershipTimer) clearInterval(membershipTimer);
          for (const ch of channels) {
            void roomClient().removeChannel(ch).catch(() => {});
          }
          reject(
            new Error("Could not connect. Check the code. (No host broadcasting state)"),
          );
        }
      }, 15000);
    })().catch(reject);
  });
}
