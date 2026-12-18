import { redactStateForViewer } from "./redactState";
import {
  ensureRoomSession,
  memberTokenHash,
  newMemberToken,
  roomClient,
  roomRpc,
  type RoomRpcResult,
} from "./roomClient";
import { isDiscordActivity } from "@/discord/detection";
import { loadReentryCode, saveReentryCode } from "./reentry";
import type { ChatMessage, GameState, Player, PlayerColor } from "./types";
import { secureNumericCode } from "@/lib/secureId";

import {
  beginCountdown,
  closePile,
  declareBimyah,
  declareSet,
  generateReentryCode,
  holdCenterCard,
  holdFreeCard,
  markActive,
  markDisconnected,
  markReconnected,
  newTournament,
  nextMatch,
  nextSeatNumber,
  openPile,
  PLAYER_COLORS,
  resetToLobby,
  setReady,
  setReadyForNext,
  swapCard,
  swapFreeCard,
} from "./engine";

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

export const MAX_SPECTATORS = 20;

export type Intent =
  | { kind: "addPlayer"; player: Player }
  | {
      kind: "identifyPlayer";
      playerId: string;
      /** The identity fields of the seat, exactly as addPlayer carries
       *  them, resolved by the joining client after the player picks
       *  Login or Play as Guest (Ronya 2026-11-03). */
      identity: Pick<
        Player,
        | "name"
        | "accountId"
        | "avatarUrl"
        | "cardBackUrl"
        | "cardBackUrls"
        | "titleUrl"
        | "badgeUrl"
        | "badgeUrl2"
        | "specialBadgeUrl"
        | "emblemUrl"
        | "emblemUrl2"
        | "victoryUrl"
        | "victoryEffectType"
        | "backgroundUrl"
        | "tabletopUrl"
        | "tableArtUrl"
      >;
    }
  | {
      kind: "refreshCosmetics";
      playerId: string;
      /** Freshly resolved cosmetics for a new match. Random decor
       *  (equipped "__random__") must re-roll EVERY match, including a
       *  match started from the previous match's end screen (Ronya
       *  2026-11-07), so each client re-resolves its own cosmetics on
       *  match transitions and pushes them with this intent. Cosmetic
       *  fields only: never name, seat, ready, or hand state. */
      cosmetics: Pick<
        Player,
        | "avatarUrl"
        | "cardBackUrl"
        | "cardBackUrls"
        | "titleUrl"
        | "badgeUrl"
        | "badgeUrl2"
        | "specialBadgeUrl"
        | "emblemUrl"
        | "emblemUrl2"
        | "victoryUrl"
        | "victoryEffectType"
        | "backgroundUrl"
        | "tabletopUrl"
        | "tableArtUrl"
      >;
    }
  | { kind: "addBot" }
  | { kind: "removeBot" }
  | { kind: "ready"; playerId: string; ready: boolean }
  | { kind: "forceStart" }
  | { kind: "openPile"; playerId: string; stackIndex: number }
  | { kind: "closePile"; playerId: string }
  | { kind: "holdCenter"; playerId: string; centerIndex: number }
  | { kind: "swap"; playerId: string; cardId: string }
  | { kind: "holdFreeCard"; viewerId: string; ownerId: string; pileIndex: number; cardId: string }
  | { kind: "swapFreeCard"; viewerId: string; cardId: string }
  | { kind: "declareSet"; playerId: string }
  | { kind: "declareBimyah"; playerId: string }
  | { kind: "playAgain" }
  | { kind: "nextMatch" }
  | { kind: "newTournament"; pointLimit: number | null }
  | { kind: "readyForNext"; playerId: string; ready: boolean }
  | { kind: "ping"; playerId: string }
  | {
      kind: "emblemLayout";
      playerId: string;
      slot: 1 | 2;
      layout: { dx: number; dy: number; s: number };
    }
  | { kind: "markDisconnected"; playerId: string }
  | { kind: "markReconnected"; playerId: string }
  | { kind: "addSpectator"; spectator: { id: string; name: string; avatarUrl?: string | null; accountId?: string | null } }
  | { kind: "removeSpectator"; spectatorId: string }
  | { kind: "chat"; message: ChatMessage }
  | {
      kind: "reclaimSeat";
      /** The seat's 4-digit reentry code. Verified by the host against
       *  its authoritative state; codes are never broadcast (2026-12-12
       *  security audit, findings 4/8/14). */
      code: string;
      /** Claimed seat id, as a hint only. The code is the credential. */
      playerId?: string;
      /** Client-generated nonce echoed in the ack state field so the
       *  reclaiming client can tell success from silence. */
      requestId: string;
    }
  | { kind: "replaceState"; state: GameState };

/** Ack the host stamps into broadcast state after a successful
 *  reclaimSeat. Carried as an extra state field (not in GameState)
 *  because both transports deliver state and nothing else reliably. */
export type ReclaimAck = {
  requestId: string;
  playerId: string;
  name: string;
  seat: number;
  at: number;
};

export function reclaimAckOf(state: GameState | null): ReclaimAck | null {
  if (!state) return null;
  const ack = (state as GameState & { reclaimAck?: unknown }).reclaimAck;
  if (!ack || typeof ack !== "object") return null;
  const a = ack as Partial<ReclaimAck>;
  return typeof a.requestId === "string" && typeof a.playerId === "string"
    ? (a as ReclaimAck)
    : null;
}

/** Wait for the host's reclaim ack for `requestId` in broadcast state.
 *  Resolves null on timeout (wrong code, locked, or host gone). */
export function waitForReclaimAck(
  session: PeerSession,
  requestId: string,
  timeoutMs = 6000,
): Promise<ReclaimAck | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ack: ReclaimAck | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve(ack);
    };
    const check = (s: GameState) => {
      const ack = reclaimAckOf(s);
      if (ack && ack.requestId === requestId) finish(ack);
    };
    const unsub = session.subscribe(check);
    const timer = setTimeout(() => finish(null), timeoutMs);
    const current = session.getState();
    if (current) check(current);
  });
}

/**
 * Strip every seat's reentryCode from state leaving the host. The host
 * keeps the authoritative copy locally and verifies reclaimSeat codes
 * against it; joiners/spectators/probes never receive a code.
 */
export function stripReentryCodes(state: GameState): GameState {
  if (!state.players.some((p) => p.reentryCode)) return state;
  return {
    ...state,
    players: state.players.map((p) =>
      p.reentryCode ? { ...p, reentryCode: undefined } : p,
    ),
  };
}

// ===== Remote-intent sanitizers (2026-12-12 security audit, finding 6) =====
// Remote payloads are untrusted JSON whatever the TypeScript types say.
// Everything a joiner supplies is rebuilt from explicit fields here.

const MAX_NAME_LEN = 24;
const MAX_CHAT_LEN = 500;
const MAX_URL_LEN = 2048;

function cleanId(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
}

function cleanName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const name = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_LEN);
  return name || fallback;
}

function cleanUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_URL_LEN) return null;
  // Cosmetic URLs are rendered as img src and interpolated into CSS
  // url(...) by other clients (audit L3/L74). Reject anything that can
  // break out of an unquoted url() or smuggle credentials, require
  // https, and allowlist the hosts the app itself issues (2026-12-18
  // audit #152; mirrors the render-side list in lib/imageUrl.ts, so
  // nothing the renderer would load is dropped here). Arbitrary
  // external hosts are rejected: they leak every viewer's IP/UA to
  // the attacker's server. Entitlement (a copied paid-decor URL on an
  // allowed host) still needs server-side cosmetic resolution.
  if (/[\s"'()\\<>`]/.test(v)) return null;
  if (/^https:\/\//i.test(v)) {
    try {
      const u = new URL(v);
      if (u.username || u.password) return null;
      const allowed =
        u.hostname.endsWith(".supabase.co") ||
        [
          "cdn.discordapp.com",
          "media.discordapp.net",
          "lh3.googleusercontent.com",
          "raw.githubusercontent.com",
          "playbimyah.com",
        ].includes(u.hostname);
      if (!allowed) return null;
    } catch {
      return null;
    }
    return v;
  }
  if (v.startsWith("/") && !v.startsWith("//")) return v;
  return null;
}

function cleanUrlList(v: unknown): (string | null)[] | null {
  if (!Array.isArray(v)) return null;
  return v.slice(0, 6).map((u) => cleanUrl(u));
}

function cleanEffectType(v: unknown): string | null {
  return typeof v === "string" && /^[a-z0-9_-]{1,64}$/i.test(v) ? v : null;
}

type CosmeticFields = Pick<
  Player,
  | "avatarUrl"
  | "cardBackUrl"
  | "cardBackUrls"
  | "titleUrl"
  | "badgeUrl"
  | "badgeUrl2"
  | "specialBadgeUrl"
  | "emblemUrl"
  | "emblemUrl2"
  | "victoryUrl"
  | "victoryEffectType"
  | "backgroundUrl"
  | "tabletopUrl"
  | "tableArtUrl"
>;

function cleanCosmetics(raw: unknown): CosmeticFields {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    avatarUrl: cleanUrl(c.avatarUrl),
    cardBackUrl: cleanUrl(c.cardBackUrl),
    cardBackUrls: cleanUrlList(c.cardBackUrls),
    titleUrl: cleanUrl(c.titleUrl),
    badgeUrl: cleanUrl(c.badgeUrl),
    badgeUrl2: cleanUrl(c.badgeUrl2),
    specialBadgeUrl: cleanUrl(c.specialBadgeUrl),
    emblemUrl: cleanUrl(c.emblemUrl),
    emblemUrl2: cleanUrl(c.emblemUrl2),
    victoryUrl: cleanUrl(c.victoryUrl),
    victoryEffectType: cleanEffectType(c.victoryEffectType),
    backgroundUrl: cleanUrl(c.backgroundUrl),
    tabletopUrl: cleanUrl(c.tabletopUrl),
    tableArtUrl: cleanUrl(c.tableArtUrl),
  };
}

function cleanEmblemLayout(v: unknown): { dx: number; dy: number; s: number } | null {
  if (!v || typeof v !== "object") return null;
  const l = v as Record<string, unknown>;
  const num = (x: unknown, lo: number, hi: number, dflt: number) =>
    typeof x === "number" && Number.isFinite(x)
      ? Math.min(hi, Math.max(lo, x))
      : dflt;
  return { dx: num(l.dx, -500, 500, 0), dy: num(l.dy, -500, 500, 0), s: num(l.s, 0.5, 2.5, 1) };
}

/** Build a seated player from explicit fields only. Gameplay state is
 *  always host-owned: a joiner cannot arrive with piles, a hand, a
 *  ready flag, bot status, or disconnect/free-card state. */
function cleanNewPlayer(raw: unknown, state: GameState): Player | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const id = cleanId(p.id);
  if (!id) return null;
  const usedColors = new Set(state.players.map((x) => x.color));
  const color: PlayerColor =
    typeof p.color === "string" &&
    (PLAYER_COLORS as string[]).includes(p.color) &&
    !usedColors.has(p.color as PlayerColor)
      ? (p.color as PlayerColor)
      : (PLAYER_COLORS.find((c) => !usedColors.has(c)) ?? PLAYER_COLORS[0]);
  // Reentry codes must be unique in the room (2026-12-18 audit #78):
  // a duplicate lets its holder reclaim the other seat. The joiner
  // saved the code it sent, so silently regenerating here would leave
  // them holding the other seat's code; reject the seat instead and
  // let the join retry mint a fresh code. A missing/invalid code is
  // host-generated avoiding existing codes (delivery to the joiner
  // rides their private seat copy; see publishSeatState).
  if (
    typeof p.reentryCode === "string" &&
    /^\d{4}$/.test(p.reentryCode) &&
    state.players.some((x) => !x.isBot && x.reentryCode === p.reentryCode)
  ) {
    return null;
  }
  const reentryCode =
    typeof p.reentryCode === "string" && /^\d{4}$/.test(p.reentryCode)
      ? p.reentryCode
      : generateReentryCode(state.players.map((x) => x.reentryCode ?? ""));
  return {
    id,
    name: cleanName(p.name, "Player"),
    color,
    isBot: false,
    ready: false,
    pendingIdentity: p.pendingIdentity === true,
    accountId: cleanId(p.accountId),
    ...cleanCosmetics(p),
    emblemLayout: cleanEmblemLayout(p.emblemLayout),
    emblemLayout2: cleanEmblemLayout(p.emblemLayout2),
    reentryCode,
    seat:
      typeof p.seat === "number" && Number.isInteger(p.seat) && p.seat > 0 && p.seat <= 16
        ? p.seat
        : undefined,
    piles: [],
    pileLocked: [],
    hand: [],
    openPileIndex: null,
    readyForNext: false,
    disconnectedAt: null,
    freeCards: false,
    freePileHolds: undefined,
    lastActiveAt: null,
  };
}

// ===== Remote-intent gate (findings 5/7/9/10) =====
// Host lifecycle actions apply locally on the host client and never
// legitimately arrive over the wire, so remote copies are rejected
// outright. Gameplay kinds must name a seated, non-bot player;
// spectator ids may only chat and manage their own spectator entry.
// NOTE: the channel is public and ids are self-asserted, so this gate
// stops host-only/state-replacement abuse and nonsense actors, but a
// participant can still claim another seat's id. Binding intents to an
// authenticated sender needs private channels or a server relay.

const HOST_ONLY_REMOTE_KINDS = new Set([
  "replaceState",
  "forceStart",
  "playAgain",
  "nextMatch",
  "newTournament",
  "addBot",
  "removeBot",
  "markDisconnected",
  "markReconnected",
]);

const SEATED_PLAYER_KINDS = new Set([
  "identifyPlayer",
  "refreshCosmetics",
  "ready",
  "openPile",
  "closePile",
  "holdCenter",
  "swap",
  "declareSet",
  "declareBimyah",
  "readyForNext",
  "ping",
  "emblemLayout",
]);

function isIntIn(v: unknown, lo: number, hi: number): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
}

export function gateRemoteIntent(state: GameState, intent: Intent): boolean {
  if (!intent || typeof intent !== "object") return false;
  const kind = (intent as { kind?: unknown }).kind;
  if (typeof kind !== "string" || HOST_ONLY_REMOTE_KINDS.has(kind)) return false;
  const seated = (id: unknown) =>
    typeof id === "string" &&
    state.players.some((p) => p.id === id && !p.isBot);
  const spectator = (id: unknown) =>
    typeof id === "string" && (state.spectators ?? []).some((s) => s.id === id);
  const i = intent as unknown as Record<string, unknown>;

  if (SEATED_PLAYER_KINDS.has(kind)) {
    if (!seated(i.playerId)) return false;
    if (kind === "ready" || kind === "readyForNext") return typeof i.ready === "boolean";
    if (kind === "openPile") return isIntIn(i.stackIndex, 0, 15);
    if (kind === "holdCenter") return isIntIn(i.centerIndex, 0, 15);
    if (kind === "swap") return cleanId(i.cardId) !== null || typeof i.cardId === "string";
    if (kind === "emblemLayout") return i.slot === 1 || i.slot === 2;
    return true;
  }
  switch (kind) {
    case "addPlayer": {
      const p = i.player as Record<string, unknown> | null;
      if (!p || typeof p !== "object" || cleanId(p.id) === null) return false;
      // The host seat identity is never claimed by a remote addPlayer
      // (2026-12-18 audit #46): the host acts locally, and a host on a
      // second device reclaims with the seat's reentry code. Roster
      // ids still need a credential the roster does not store yet.
      if (state.hostId && p.id === state.hostId) return false;
      return true;
    }
    case "holdFreeCard":
      return seated(i.viewerId) && seated(i.ownerId) && isIntIn(i.pileIndex, 0, 15);
    case "swapFreeCard":
      return seated(i.viewerId);
    case "addSpectator": {
      const s = i.spectator as Record<string, unknown> | null;
      if (!s || typeof s !== "object" || cleanId(s.id) === null) return false;
      // A spectator id may never collide with a seated player (bots
      // included): transports bind tokens to that id, and a collision
      // is how a spectator acted as the seat (2026-12-18 #4/#47).
      return !state.players.some((p) => p.id === s.id);
    }
    case "removeSpectator":
      return spectator(i.spectatorId);
    case "chat": {
      const m = i.message as Record<string, unknown> | null;
      return (
        !!m &&
        typeof m === "object" &&
        typeof m.text === "string" &&
        (seated(m.authorId) || spectator(m.authorId))
      );
    }
    case "reclaimSeat":
      return (
        typeof i.code === "string" &&
        /^\d{4}$/.test(i.code) &&
        cleanId(i.requestId) !== null &&
        (i.playerId === undefined || cleanId(i.playerId) !== null)
      );
    default:
      return false;
  }
}

// Reclaim rate limit: lock reclaim after 5 failed codes in a minute,
// keyed by room and (2026-12-18 audit #6/#77) by sender token, so a
// sender's own failures follow them and a success never erases the
// budget. Host-process local. The room cap still lets a sustained
// attacker delay legit reclaim (#77 residual): closing that needs a
// longer credential than the 4-digit manual-entry code.
const reclaimFailures = new Map<string, number[]>();
const RECLAIM_MAX_FAILURES = 5;
const RECLAIM_WINDOW_MS = 60_000;

function reclaimLocked(key: string, now: number): boolean {
  const recent = (reclaimFailures.get(key) ?? []).filter(
    (t) => now - t < RECLAIM_WINDOW_MS,
  );
  reclaimFailures.set(key, recent);
  if (reclaimFailures.size > 512) {
    for (const [k, v] of reclaimFailures) {
      if (v.every((t) => now - t >= RECLAIM_WINDOW_MS)) reclaimFailures.delete(k);
    }
  }
  return recent.length >= RECLAIM_MAX_FAILURES;
}

function recordReclaimFailure(key: string, now: number): void {
  const failures = reclaimFailures.get(key) ?? [];
  failures.push(now);
  reclaimFailures.set(key, failures);
}

export type RemoteIntentOptions = {
  /** Stable sender identity (member/seat token hash) for budgets. */
  senderKey?: string;
  /** Rotate the seat's reentry code on successful reclaim (#21).
   *  Only transports that can deliver the new code to the seat
   *  (Realtime private seat copy) may set this. */
  rotateReentry?: boolean;
  /** Refuse reclaim of a seat the host still sees as connected
   *  (#18). Realtime passes last-seen data; Discord polling has no
   *  liveness signal and cannot set this yet. */
  seatConnected?: (playerId: string) => boolean;
};

// ===== Remote-intent rate limits (audit M4) =====
// Sliding windows keyed by room + actor, host-process local. Limits are
// set well above legitimate play (ready retries arm 20 resends, activity
// pings are throttled to 1 per 3s, chat is human typed) and exist to
// stop flood loops from forcing full-state rebroadcasts. Actor ids are
// self-asserted on the public channel, so a room-wide cap backs up the
// per-actor caps against id rotation.
const RATE_WINDOWS: Record<string, { max: number; windowMs: number }> = {
  all: { max: 120, windowMs: 10_000 },
  chat: { max: 15, windowMs: 10_000 },
  join: { max: 30, windowMs: 60_000 },
  room: { max: 600, windowMs: 10_000 },
};
const JOIN_KINDS = new Set([
  "addPlayer",
  "addSpectator",
  "removeSpectator",
  "identifyPlayer",
  "refreshCosmetics",
]);
const intentRateLog = new Map<string, number[]>();

function rateOk(key: string, bucket: string, now: number): boolean {
  const { max, windowMs } = RATE_WINDOWS[bucket];
  const recent = (intentRateLog.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    intentRateLog.set(key, recent);
    return false;
  }
  recent.push(now);
  intentRateLog.set(key, recent);
  // Bound the map itself: drop stale keys when it grows large.
  if (intentRateLog.size > 512) {
    for (const [k, v] of intentRateLog) {
      if (v.every((t) => now - t >= 60_000)) intentRateLog.delete(k);
    }
  }
  return true;
}

function remoteIntentActorId(intent: Intent): string {
  const i = intent as unknown as Record<string, unknown>;
  const candidate =
    i.playerId ??
    i.viewerId ??
    i.spectatorId ??
    (i.player as Record<string, unknown> | null)?.id ??
    (i.spectator as Record<string, unknown> | null)?.id ??
    (i.message as Record<string, unknown> | null)?.authorId ??
    "unknown";
  return typeof candidate === "string" ? candidate.slice(0, 64) : "unknown";
}

/** Exported for tests. Returns false when the intent is over a limit. */
export function remoteIntentRateOk(
  roomId: string,
  intent: Intent,
  now: number = Date.now(),
): boolean {
  const actor = remoteIntentActorId(intent);
  if (!rateOk(`${roomId}:room`, "room", now)) return false;
  if (!rateOk(`${roomId}:${actor}:all`, "all", now)) return false;
  if (intent.kind === "chat" && !rateOk(`${roomId}:${actor}:chat`, "chat", now)) {
    return false;
  }
  if (JOIN_KINDS.has(intent.kind) && !rateOk(`${roomId}:${actor}:join`, "join", now)) {
    return false;
  }
  return true;
}

/**
 * Apply an intent that arrived over the wire (broadcast or Discord
 * polling). Host-local intents keep using applyIntent directly.
 */
export function applyRemoteIntent(
  state: GameState,
  intent: Intent,
  opts: RemoteIntentOptions = {},
): GameState {
  if (!gateRemoteIntent(state, intent)) return state;
  if (!remoteIntentRateOk(state.id, intent)) return state;
  if (intent.kind === "reclaimSeat") {
    const now = Date.now();
    const senderKey = opts.senderKey
      ? `${state.id}:sender:${opts.senderKey.slice(0, 64)}`
      : null;
    if (reclaimLocked(state.id, now)) return state;
    if (senderKey && reclaimLocked(senderKey, now)) return state;
    // A hinted reclaim only ever matches the hinted seat (#78): no
    // fall-through to another seat sharing or matching the code.
    const seat = intent.playerId
      ? state.players.find(
          (p) => p.id === intent.playerId && !p.isBot && p.reentryCode === intent.code,
        )
      : state.players.find((p) => !p.isBot && p.reentryCode === intent.code);
    if (!seat) {
      recordReclaimFailure(state.id, now);
      if (senderKey) recordReclaimFailure(senderKey, now);
      return state;
    }
    // Correct code for a seat the host still sees connected: refuse
    // without burning failure budget (#18). The legit owner retries
    // once the old session is actually gone.
    if (opts.seatConnected?.(seat.id)) return state;
    // Success does not clear failures (#6): a seated attacker used
    // their own known code to erase the room budget between guesses.
    const idx = state.players.findIndex((p) => p.id === seat.id);
    const ack: ReclaimAck = {
      requestId: intent.requestId,
      playerId: seat.id,
      name: seat.name,
      seat: seat.seat ?? idx + 1,
      at: now,
    };
    let next = markReconnected(state, seat.id);
    if (opts.rotateReentry) {
      // Single-use codes (#21): the code that just proved ownership
      // dies here; the fresh code reaches only this seat's private
      // copy (publishSeatState), never the spectator broadcast.
      const fresh = generateReentryCode(
        next.players.filter((p) => p.id !== seat.id).map((p) => p.reentryCode ?? ""),
      );
      next = {
        ...next,
        players: next.players.map((p) =>
          p.id === seat.id ? { ...p, reentryCode: fresh } : p,
        ),
      };
    }
    return { ...next, reclaimAck: ack } as GameState;
  }
  return applyIntent(state, intent);
}

export function applyIntent(state: GameState, intent: Intent): GameState {
  switch (intent.kind) {
    case "addPlayer": {
      if (state.status !== "lobby") return state;
      if (state.players.some((p) => p.id === intent.player.id)) return state;
      if (state.players.length >= (state.maxSeats ?? 4)) return state;
      // Tournament lock (Ronya 2026-11-02): once a tournament's first
      // match has been played, its seats belong to the roster captured
      // when that match began. A player id that is not on the roster
      // cannot take a seat midway (the join page offers them Spectate
      // instead); a roster member who was dropped between matches gets
      // their original seat back.
      const tournamentUnderway =
        state.mode === "tournament" &&
        (state.matchNumber > 1 || state.matchHistory.length > 0);
      const rosterEntry = tournamentUnderway
        ? state.tournamentRoster?.find((r) => r.playerId === intent.player.id)
        : undefined;
      if (tournamentUnderway && !rosterEntry) return state;
      // Seat assignment is host-authoritative (Ronya, 2026-10-27): keep the
      // joiner's proposed seat only if it is still free, otherwise assign
      // the smallest free seat number. The seat is the player's rejoin lock
      // for this room once the match starts.
      const usedSeats = new Set(state.players.map((p, i) => p.seat ?? i + 1));
      const proposed = rosterEntry ? rosterEntry.seat : intent.player.seat;
      const seat =
        proposed && Number.isInteger(proposed) && proposed > 0 && !usedSeats.has(proposed)
          ? proposed
          : nextSeatNumber(state.players);
      // Explicit-field rebuild (finding 6): never spread the joiner's
      // object into authoritative state.
      const cleaned = cleanNewPlayer(intent.player, state);
      if (!cleaned) return state;
      const player = { ...cleaned, seat };
      return {
        ...state,
        players: [...state.players, player],
        scores: { ...state.scores, [player.id]: state.scores[player.id] ?? 0 },
      };
    }
    case "addBot": {
      if (state.status !== "lobby") return state;
      if (state.players.length >= (state.maxSeats ?? 4)) return state;
      const usedColors = new Set(state.players.map((p) => p.color));
      const color = PLAYER_COLORS.find((c) => !usedColors.has(c)) ?? PLAYER_COLORS[0];
      const usedNums = new Set(
        state.players
          .filter((p) => p.isBot)
          .map((p) => {
            const m = /^Bot\s+(\d+)$/.exec(p.name);
            return m ? parseInt(m[1], 10) : 0;
          }),
      );
      let n = 1;
      while (usedNums.has(n)) n++;
      const bot: Player = {
        id: `bot_${Date.now()}_${n}`,
        name: `Bot ${n}`,
        color,
        isBot: true,
        ready: true,
        seat: nextSeatNumber(state.players),
        avatarUrl: null,
        cardBackUrl: null,
        piles: [],
        pileLocked: [],
        hand: [],
        openPileIndex: null,
      };
      return {
        ...state,
        players: [...state.players, bot],
        scores: { ...state.scores, [bot.id]: 0 },
      };
    }
    case "removeBot": {
      if (state.status !== "lobby") return state;
      const idx = state.players.findIndex((p) => p.isBot);
      if (idx === -1) return state;
      const removed = state.players[idx];
      return {
        ...state,
        players: state.players.filter((_, i) => i !== idx),
        scores: Object.fromEntries(
          Object.entries(state.scores).filter(([k]) => k !== removed.id)
        ),
      };
    }
    case "ready":
      return setReady(state, intent.playerId, intent.ready);
    case "identifyPlayer": {
      // An invited player who took a pending seat from a share link
      // resolves their identity (Ronya 2026-11-03). Only a pending seat
      // can be identified, and only once: the flag clears here, so a
      // later identifyPlayer for the same seat is ignored.
      const target = state.players.find((p) => p.id === intent.playerId);
      if (!target || !target.pendingIdentity) return state;
      if (state.status !== "lobby") return state;
      const identity = intent.identity as unknown as Record<string, unknown>;
      const players = state.players.map((p) =>
        p.id === intent.playerId
          ? {
              ...p,
              name: cleanName(identity?.name, p.name),
              accountId: cleanId(identity?.accountId),
              ...cleanCosmetics(identity),
              pendingIdentity: false,
            }
          : p,
      );
      return { ...state, players };
    }
    case "refreshCosmetics": {
      // Per-match Random decor re-roll (Ronya 2026-11-07). Applies to any
      // identified seat in any status; a pending seat still resolves
      // through identifyPlayer instead.
      const target = state.players.find((p) => p.id === intent.playerId);
      if (!target || target.pendingIdentity) return state;
      const players = state.players.map((p) =>
        p.id === intent.playerId ? { ...p, ...cleanCosmetics(intent.cosmetics) } : p,
      );
      return { ...state, players };
    }
    case "forceStart": {
      // Host-started lobby: used when the host is spectating their own
      // room (not seated), so no ready-up can ever complete. The host's
      // client sends this once at least 2 players/bots are seated; other
      // clients' copies are ignored because only the host applies intents.
      return beginCountdown(state);
    }
    case "openPile":
      return openPile(state, intent.playerId, intent.stackIndex);
    case "closePile":
      return closePile(state, intent.playerId);
    case "holdCenter":
      return holdCenterCard(state, intent.playerId, intent.centerIndex);
    case "swap":
      return swapCard(state, intent.playerId, intent.cardId);
    case "holdFreeCard":
      return holdFreeCard(state, intent.viewerId, intent.ownerId, intent.pileIndex, intent.cardId);
    case "swapFreeCard":
      return swapFreeCard(state, intent.viewerId, intent.cardId);
    case "declareSet":
      return declareSet(state, intent.playerId);
    case "declareBimyah":
      return declareBimyah(state, intent.playerId);
    case "playAgain":
      return resetToLobby(state);
    case "nextMatch":
      return nextMatch(state);
    case "newTournament":
      return newTournament(state, intent.pointLimit);
    case "readyForNext":
      return setReadyForNext(state, intent.playerId, intent.ready);
    case "ping":
      return markActive(state, intent.playerId);
    case "emblemLayout": {
      // Update the player's emblem layout for the dragged slot only.
      // (This previously wrapped the layout in an object keyed by slot
      // and always wrote to emblemLayout, which corrupted the left
      // emblem's shared layout after its first drag and left it stuck;
      // slot 2 writes landed there too. Mirrors the peer.ts reducer.)
      const layout = cleanEmblemLayout(intent.layout);
      if (!layout || (intent.slot !== 1 && intent.slot !== 2)) return state;
      return {
        ...state,
        players: state.players.map((p) =>
          p.id === intent.playerId
            ? intent.slot === 1
              ? { ...p, emblemLayout: layout }
              : { ...p, emblemLayout2: layout }
            : p,
        ),
      };
    }
    case "markDisconnected":
      return markDisconnected(state, intent.playerId);
    case "markReconnected":
      return markReconnected(state, intent.playerId);
    case "addSpectator": {
      const spectators = state.spectators ?? [];
      const rawSpec = intent.spectator as unknown as Record<string, unknown>;
      const specId = cleanId(rawSpec?.id);
      if (!specId) return state;
      // Spectator ids never collide with a seated player (#4/#47),
      // including host-local registration.
      if (state.players.some((p) => p.id === specId)) return state;
      const incoming = {
        id: specId,
        name: cleanName(rawSpec.name, "Spectator"),
        avatarUrl: cleanUrl(rawSpec.avatarUrl),
        accountId: cleanId(rawSpec.accountId),
      };
      const existing = spectators.find((s) => s.id === specId);
      if (!existing) {
        if (spectators.length >= MAX_SPECTATORS) return state;
        return { ...state, spectators: [...spectators, incoming] };
      }
      // A spectator's connection hello registers a placeholder entry
      // ("Spectator", no avatar) before their full addSpectator intent
      // arrives carrying the real name and avatar. Merge so the richer
      // data wins instead of dropping the intent as a duplicate, and
      // never let a later placeholder downgrade good data (Ronya
      // 2026-11-02: the viewers list showed "Spectator" with an S
      // initial for a signed-in spectator who had an avatar).
      const merged = {
        ...existing,
        name:
          incoming.name && incoming.name !== "Spectator"
            ? incoming.name
            : existing.name,
        avatarUrl: incoming.avatarUrl ?? existing.avatarUrl ?? null,
        accountId: incoming.accountId ?? existing.accountId ?? null,
      };
      if (
        merged.name === existing.name &&
        merged.avatarUrl === (existing.avatarUrl ?? null) &&
        merged.accountId === (existing.accountId ?? null)
      ) {
        return state;
      }
      return {
        ...state,
        spectators: spectators.map((s) => (s.id === existing.id ? merged : s)),
      };
    }
    case "removeSpectator": {
      const spectators = state.spectators ?? [];
      return { ...state, spectators: spectators.filter((s) => s.id !== intent.spectatorId) };
    }
    case "chat": {
      const messages = state.chat ?? [];
      const raw = intent.message as unknown as Record<string, unknown>;
      if (!raw || typeof raw.text !== "string") return state;
      const text = raw.text.slice(0, MAX_CHAT_LEN);
      if (!text.trim()) return state;
      // Author identity comes from the state record, never the payload:
      // a sender cannot post under another seat's name/avatar (finding 6).
      const authorPlayer = state.players.find((p) => p.id === raw.authorId);
      const authorSpec = authorPlayer
        ? undefined
        : (state.spectators ?? []).find((s) => s.id === raw.authorId);
      if (!authorPlayer && !authorSpec) return state;
      const id = cleanId(raw.id) ?? `m_${Date.now().toString(36)}`;
      if (messages.some((m) => m.id === id)) return state;
      const message: ChatMessage = {
        id,
        // Only seated players may post in match chat; a spectator
        // payload claiming channel "match" is filed as spectator chat.
        channel:
          authorPlayer && raw.channel !== "spectator" ? "match" : "spectator",
        authorId: authorPlayer?.id ?? authorSpec!.id,
        authorAccountId: authorPlayer?.accountId ?? authorSpec?.accountId ?? null,
        authorName: authorPlayer?.name ?? authorSpec!.name,
        avatarUrl: authorPlayer?.avatarUrl ?? authorSpec?.avatarUrl ?? null,
        color: authorPlayer?.color ?? null,
        isSpectator: !authorPlayer,
        text,
        ts: Date.now(),
      };
      return { ...state, chat: [...messages, message].slice(-50) };
    }
    case "reclaimSeat":
      // Host-verified in applyRemoteIntent (rate limit + ack). A local
      // copy has no credential to check, so it does nothing here.
      return state;
    case "replaceState":
      return intent.state;
    default:
      return state;
  }
}

/**
 * Structural check for state broadcasts a joiner receives (audit L13).
 * The channel is public, so this cannot prove the sender is the host;
 * it rejects malformed or oversized payloads that would crash the
 * renderer or bloat localStorage, and state for a different room.
 * Sender authentication needs private channels or a server relay
 * (see hidden-cards design doc).
 */
export function isPlausibleGameState(v: unknown, code: string): v is GameState {
  if (!v || typeof v !== "object") return false;
  // Total-size cap first (2026-12-18 audit #76): array counts alone
  // left names/URLs/chat/nested records unbounded. A legit state
  // (16 players, 200 chat lines, cosmetic URLs) is far under this.
  try {
    if (JSON.stringify(v).length > 512_000) return false;
  } catch {
    return false;
  }
  const s = v as Record<string, unknown>;
  if (s.id !== code) return false;
  if (!["lobby", "countdown", "playing", "won"].includes(s.status as string)) {
    return false;
  }
  const strOk = (x: unknown, max: number) =>
    x === undefined || x === null || (typeof x === "string" && x.length <= max);
  const cardOk = (c: unknown) => {
    if (!c || typeof c !== "object") return false;
    const card = c as Record<string, unknown>;
    return (
      typeof card.id === "string" && card.id.length <= 128 &&
      typeof card.rank === "string" && card.rank.length <= 4 &&
      typeof card.suit === "string" && card.suit.length <= 4
    );
  };
  if (!Array.isArray(s.players) || s.players.length > 16) return false;
  for (const p of s.players) {
    if (!p || typeof p !== "object") return false;
    const pl = p as Record<string, unknown>;
    if (typeof pl.id !== "string" || pl.id.length > 128) return false;
    if (typeof pl.name !== "string" || pl.name.length > 128) return false;
    if (!strOk(pl.accountId, 128) || !strOk(pl.reentryCode, 16)) return false;
    for (const urlField of [
      "avatarUrl", "cardBackUrl", "titleUrl", "badgeUrl", "badgeUrl2",
      "specialBadgeUrl", "emblemUrl", "emblemUrl2", "victoryUrl",
      "backgroundUrl", "tabletopUrl", "tableArtUrl",
    ]) {
      if (!strOk(pl[urlField], MAX_URL_LEN)) return false;
    }
    if (
      pl.cardBackUrls !== undefined && pl.cardBackUrls !== null &&
      (!Array.isArray(pl.cardBackUrls) || pl.cardBackUrls.length > 6 ||
        !pl.cardBackUrls.every((u) => strOk(u, MAX_URL_LEN)))
    ) return false;
    if (!Array.isArray(pl.piles) || pl.piles.length > 8) return false;
    for (const pile of pl.piles) {
      if (!Array.isArray(pile) || pile.length > 60 || !pile.every(cardOk)) return false;
    }
    if (!Array.isArray(pl.hand) || pl.hand.length > 8 || !pl.hand.every(cardOk)) {
      return false;
    }
  }
  if (!Array.isArray(s.center) || s.center.length > 8) return false;
  for (const slot of s.center) {
    if (!slot || typeof slot !== "object") return false;
    const sl = slot as Record<string, unknown>;
    if (sl.card !== null && sl.card !== undefined && !cardOk(sl.card)) return false;
    if (!strOk(sl.heldBy, 128)) return false;
  }
  if (s.scores !== undefined) {
    if (!s.scores || typeof s.scores !== "object" || Array.isArray(s.scores)) return false;
    const entries = Object.entries(s.scores as Record<string, unknown>);
    if (entries.length > 32) return false;
    if (!entries.every(([k, val]) => k.length <= 128 && typeof val === "number" && Number.isFinite(val))) {
      return false;
    }
  }
  if (s.matchHistory !== undefined && (!Array.isArray(s.matchHistory) || s.matchHistory.length > 200)) {
    return false;
  }
  if (s.tournamentRoster !== undefined && (!Array.isArray(s.tournamentRoster) || s.tournamentRoster.length > 16)) {
    return false;
  }
  if (s.spectators !== undefined) {
    if (!Array.isArray(s.spectators) || s.spectators.length > MAX_SPECTATORS) return false;
    for (const spec of s.spectators) {
      if (!spec || typeof spec !== "object") return false;
      const sp = spec as Record<string, unknown>;
      if (typeof sp.id !== "string" || sp.id.length > 128) return false;
      if (!strOk(sp.name, 128) || !strOk(sp.avatarUrl, MAX_URL_LEN)) return false;
    }
  }
  if (s.chat !== undefined) {
    if (!Array.isArray(s.chat) || s.chat.length > 200) return false;
    for (const m of s.chat) {
      if (!m || typeof m !== "object") return false;
      const msg = m as Record<string, unknown>;
      if (!strOk(msg.id, 128) || !strOk(msg.authorId, 128)) return false;
      if (!strOk(msg.authorName, 128) || !strOk(msg.avatarUrl, MAX_URL_LEN)) return false;
      if (typeof msg.text !== "string" || msg.text.length > 2000) return false;
    }
  }
  return true;
}

export type PeerSession = {
  meId: string;
  code: string;
  isHost: boolean;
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
export function matchResultSeats(state: GameState, hostId?: string) {
  return state.players.map((p) => ({
    seat_id: p.id,
    account_id: p.accountId ?? null,
    is_bot: p.isBot,
    guest: !p.isBot && p.name.startsWith("_"),
    sets_locked: p.pileLocked?.filter(Boolean).length ?? 0,
    is_host: hostId ? p.id === hostId : p.id === state.hostId,
  }));
}

async function recordMatchResult(
  code: string,
  state: GameState,
  durationMs: number | null,
): Promise<void> {
  try {
    await roomRpc("record_match_result", {
      p_code: code,
      p_match_number: state.matchNumber,
      p_winner_seat: state.winnerId,
      p_champion_seat: state.championId ?? null,
      p_mode: state.mode,
      p_point_limit: state.mode === "tournament" ? (state.pointLimit ?? null) : null,
      p_duration_ms: durationMs,
      p_seats: matchResultSeats(state),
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
  await ensureRoomSession();
  return tryHost(code, initialState, hostId);
}

type MemberInfo = { role: string; seatId: string | null };

async function tryHost(
  code: string,
  initialState: GameState,
  hostId: string,
): Promise<PeerSession> {
  const memberToken = newMemberToken();
  const tokenHash = await memberTokenHash(memberToken);
  const created: RoomRpcResult = await roomRpc("create_game_room", {
    p_code: code,
    p_host_seat: hostId,
    p_token_hash: tokenHash,
  });
  if (!created.ok) {
    throw new Error(
      created.reason === "taken"
        ? "Room code taken"
        : "Could not create the room. Try again.",
    );
  }

  const listeners = new Set<(s: GameState) => void>();
  let state: GameState = { ...initialState, id: code };
  const lastSeen = new Map<string, number>();
  // Member token hash -> bound seat, learned on bind/lookup so intent
  // sender checks do not hit the database per intent. Entries expire
  // (2026-12-18 audit #20): a seat reclaimed by another member or a
  // rotated token must not keep acting from a stale cache entry, and
  // binds invalidate other entries for the seat immediately.
  const memberByTokenHash = new Map<string, MemberInfo & { cachedAt: number }>();
  const MEMBER_CACHE_TTL_MS = 60_000;
  // Unknown-token negative cache + lookup budget (#19): rotating
  // random tokens must not force unbounded RPC lookups.
  const unknownTokenHashes = new Map<string, number>();
  let lookupWindowStart = 0;
  let lookupsInWindow = 0;
  function invalidateSeatCache(seatId: string, keepHash: string) {
    for (const [hash, info] of memberByTokenHash) {
      if (info.seatId === seatId && hash !== keepHash) {
        memberByTokenHash.delete(hash);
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

  // Room heartbeat: keeps the room row alive and proves the host is
  // present, so the stale-host takeover in create_game_room can tell
  // an abandoned room from a live one.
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
    // Negative cache + per-room lookup budget (#19): hello/ping/intent
    // floods with rotating tokens stop at the host, not the database.
    const unknownUntil = unknownTokenHashes.get(hash);
    if (unknownUntil && unknownUntil > now) return null;
    if (now - lookupWindowStart >= 60_000) {
      lookupWindowStart = now;
      lookupsInWindow = 0;
    }
    if (lookupsInWindow >= 60) return null;
    lookupsInWindow++;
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
      memberByTokenHash.set(hash, { ...info, cachedAt: now });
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
      // Bind only a seat this intent actually created (2026-12-18
      // audit #5): a rejected addPlayer naming an existing seat must
      // not bind the sender's token to that seat.
      const wasSeated = state.players.some((p) => p.id === intent.player.id);
      applyAndBroadcast((s) => applyRemoteIntent(s, intent));
      const seated = state.players.find((p) => p.id === intent.player.id);
      if (seated && !wasSeated && typeof token === "string") {
        const hash = member.hash;
        const bound = await roomRpc("bind_game_seat", {
          p_code: code,
          p_token_hash: hash,
          p_seat_id: seated.id,
          p_account_id: seated.accountId ?? null,
        }).catch(() => null);
        if (bound?.ok) {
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
      return;
    }

    if (intent.kind === "reclaimSeat") {
      // A sender already bound to a seat never reclaims (#6): that
      // path reset the failure budget and steals other seats.
      if ((member.role === "player" || member.role === "host") && member.seatId) {
        return;
      }
      const before = reclaimAckOf(state);
      applyAndBroadcast((s) =>
        applyRemoteIntent(s, intent, {
          senderKey: member.hash,
          // Rotation happens below, only after the seat bind lands,
          // so a failed bind never strands the owner on a dead code.
          rotateReentry: false,
          seatConnected: (playerId) => {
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
          const seat = state.players.find((p) => p.id === ack.playerId);
          const bound = await roomRpc("bind_game_seat", {
            p_code: code,
            p_token_hash: hash,
            p_seat_id: ack.playerId,
            p_account_id: seat?.accountId ?? null,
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
      return;
    }

    if (intent.kind === "addSpectator") {
      if (member.role !== "spectator" || member.seatId !== intent.spectator.id) {
        return;
      }
      applyAndBroadcast((s) => applyRemoteIntent(s, intent));
      return;
    }
    if (intent.kind === "removeSpectator") {
      if (member.role !== "spectator" || member.seatId !== intent.spectatorId) return;
      applyAndBroadcast((s) => applyRemoteIntent(s, intent));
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
      applyAndBroadcast((s) => applyRemoteIntent(s, intent));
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
    applyAndBroadcast((s) => applyRemoteIntent(s, intent));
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
            loadReentryCode(code) !== own.reentryCode
          ) {
            saveReentryCode(code, own.reentryCode);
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
      if (boundSeatId) subscribeTopic(seatTopic(code, boundSeatId), true);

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
