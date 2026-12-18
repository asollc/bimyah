// Discord polling fallback for game sessions.
// Uses our API proxy (playbimyah.com) instead of direct Supabase,
// because Discord's iframe blocks requests to supabase.co.
//
// Hidden cards (2026-12-12): the server stores the full state but
// returns only the redacted copy the caller's seat token is entitled
// to (spectator view with no bound seat). Intents carry the seat
// token; the server stamps the bound seat onto each intent and the
// host rejects actor spoofing. When the host accepts an addPlayer or
// reclaimSeat it binds the joiner's token hash to the seat via the
// host-secret bindSeat action.
import type { GameState } from "./types";
import { secureNumericCode } from "@/lib/secureId";

export type Intent = {
  kind: string;
  [key: string]: unknown;
};

export type PeerSession = {
  meId: string;
  code: string;
  isHost: boolean;
  subscribe: (cb: (s: GameState) => void) => () => void;
  getState: () => GameState;
  setState: (mutator: (s: GameState) => GameState) => void;
  sendIntent: (intent: Intent) => void;
  connectionCount: () => number;
  reconnect: () => void;
  isConnected: () => boolean;
  destroy: () => void;
};

const POLL_STATE_MS = 1000;
const POLL_INTENT_MS = 500;

// Host secret per room code, issued by the server in the create
// response (2026-12-12 security audit). Held in memory only and sent
// back on host-only actions (update/getIntents/destroy/bindSeat/
// recordResult) so the server can tell the real host from anyone who
// knows the room code.
const hostSecrets = new Map<string, string>();

function hostAuth(code: string): Record<string, unknown> {
  const secret = hostSecrets.get(code);
  return secret ? { hostSecret: secret } : {};
}

function fourDigitCode(): string {
  return secureNumericCode(4);
}

function newSeatToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function api(action: string, params: Record<string, unknown>) {
  const res = await fetch("/api/discord/game", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...params }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || "API failed");
  return json;
}

export async function hostGamePolling(
  initialState: GameState,
  hostId: string,
): Promise<PeerSession> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = fourDigitCode();
    try {
      return await tryHostPolling(code, initialState, hostId);
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
  throw new Error("Failed to host game");
}

async function tryHostPolling(
  code: string,
  initialState: GameState,
  hostId: string,
): Promise<PeerSession> {
  let state: GameState = { ...initialState, id: code };
  const listeners = new Set<(s: GameState) => void>();
  let destroyed = false;
  let lastIntentId = 0;
  let playingStartedAt: number | null =
    state.status === "playing" ? Date.now() : null;
  let recordedMatchKey: string | null = null;

  // Write initial state via proxy. Reentry codes never leave the host
  // (findings 4/8/14); the authoritative copy stays in `state` here.
  const { stripReentryCodes } = await import("./realtime");
  const created = await api("create", { code, state: stripReentryCodes(state) });
  if (typeof created.hostSecret === "string" && created.hostSecret) {
    hostSecrets.set(code, created.hostSecret);
  }

  function notifyLocal() {
    for (const cb of listeners) cb(state);
  }

  function noteTransition(prev: GameState, next: GameState) {
    if (next.status === "playing" && prev.status !== "playing") {
      playingStartedAt = Date.now();
    }
    if (next.status === "won" && prev.status !== "won" && next.winnerId) {
      const key = `${code}:${next.matchNumber}`;
      if (recordedMatchKey === key) return;
      recordedMatchKey = key;
      void (async () => {
        try {
          const { matchResultSeats } = await import("./realtime");
          await api("recordResult", {
            code,
            ...hostAuth(code),
            result: {
              match_number: next.matchNumber,
              winner_seat: next.winnerId,
              champion_seat: next.championId ?? null,
              mode: next.mode,
              point_limit:
                next.mode === "tournament" ? (next.pointLimit ?? null) : null,
              duration_ms: playingStartedAt
                ? Date.now() - playingStartedAt
                : null,
              seats: matchResultSeats(next, hostId),
            },
          });
        } catch {
          /* recording must never break the win screen */
        }
      })();
    }
  }

  function setStateLocal(mutator: (s: GameState) => GameState) {
    const prev = state;
    const next = mutator(state);
    if (next === state) return;
    state = next;
    noteTransition(prev, next);
    notifyLocal();
    void writeState();
  }

  async function writeState() {
    if (destroyed) return;
    try {
      const { stripReentryCodes } = await import("./realtime");
      await api("update", { code, state: stripReentryCodes(state), ...hostAuth(code) });
    } catch {
      /* write failed, retry next time */
    }
  }

  async function bindSeat(
    tokenHash: unknown,
    seatId: string,
    accountId: string | null,
  ) {
    if (typeof tokenHash !== "string") return;
    try {
      await api("bindSeat", {
        code,
        ...hostAuth(code),
        seatId,
        tokenHash,
        accountId,
      });
      await writeState();
    } catch {
      /* joiner keeps the spectator view until the next bind retry */
    }
  }

  async function pollIntents() {
    if (destroyed) return;
    try {
      const json = await api("getIntents", { code, afterId: lastIntentId, ...hostAuth(code) });
      const intents = json.intents || [];
      if (intents.length === 0) return;
      const { applyRemoteIntent, gateRemoteIntent, reclaimAckOf } =
        await import("./realtime");
      for (const row of intents) {
        // One malformed intent must not discard the batch (2026-12-18
        // audit #17): shape-check before dereferencing, and isolate
        // each row so a throw drops only that row.
        try {
          if (typeof row?.id === "number") {
            lastIntentId = Math.max(lastIntentId, row.id);
          }
          const raw = row?.intent as Record<string, unknown> | null;
          if (!raw || typeof raw !== "object") continue;
          const { _seatId, _role, _tokenHash, ...rest } = raw;
          const intent = rest as unknown as import("./realtime").Intent;
          if (!gateRemoteIntent(state, intent)) continue;
          // Sender binding: the server stamped the seat this token
          // owns. addPlayer/reclaimSeat may arrive unbound; everything
          // else must act as the bound seat, in the bound role (#4).
          const boundSeat = typeof _seatId === "string" ? _seatId : null;
          const senderKey = typeof _tokenHash === "string" ? _tokenHash : undefined;
          if (intent.kind === "addPlayer") {
            if (_role === "spectator") continue;
            if (boundSeat && boundSeat !== intent.player.id) continue;
            // Bind only a seat this intent actually created (#3): a
            // rejected addPlayer naming an existing seat must not
            // bind the sender's token to that seat.
            const wasSeated = state.players.some((p) => p.id === intent.player.id);
            const prev = state;
            state = applyRemoteIntent(state, intent, { senderKey });
            noteTransition(prev, state);
            const seated = state.players.find((p) => p.id === intent.player.id);
            if (seated && !wasSeated) {
              void bindSeat(_tokenHash, seated.id, seated.accountId ?? null);
            }
            continue;
          }
          if (intent.kind === "reclaimSeat") {
            // Already-bound players never reclaim (#6).
            if (_role === "player" && boundSeat) continue;
            const prev = state;
            const ackBefore = reclaimAckOf(state);
            state = applyRemoteIntent(state, intent, { senderKey });
            noteTransition(prev, state);
            const ack = reclaimAckOf(state);
            // Bind only on a fresh ack (#3), never a stale one.
            if (ack && ack.requestId === intent.requestId && ack !== ackBefore) {
              const seat = state.players.find((p) => p.id === ack.playerId);
              void bindSeat(_tokenHash, ack.playerId, seat?.accountId ?? null);
            }
            continue;
          }
          if (intent.kind === "addSpectator") {
            if (_role !== "spectator" || boundSeat !== intent.spectator.id) continue;
          } else if (intent.kind === "removeSpectator") {
            if (_role !== "spectator" || boundSeat !== intent.spectatorId) continue;
          } else if (intent.kind === "chat") {
            if (boundSeat !== intent.message.authorId) continue;
            const authorIsPlayer = state.players.some(
              (p) => p.id === intent.message.authorId,
            );
            if (authorIsPlayer && _role !== "player") continue;
            if (!authorIsPlayer && _role !== "spectator") continue;
          } else {
            const actor =
              (intent as { playerId?: string }).playerId ??
              (intent as { viewerId?: string }).viewerId;
            if (_role !== "player" || !boundSeat || actor !== boundSeat) continue;
          }
          const prev = state;
          state = applyRemoteIntent(state, intent, { senderKey });
          noteTransition(prev, state);
        } catch {
          /* drop the malformed row, keep the rest of the batch */
        }
      }
      notifyLocal();
      await writeState();
    } catch {
      /* poll failed, retry next interval */
    }
  }

  const intentTimer = setInterval(pollIntents, POLL_INTENT_MS);
  // Heartbeat: the server reaps Discord rooms idle past its TTL
  // (audit M15), so a live host rewrites state every minute even when
  // nothing changed (idle lobby). Also keeps the public listing fresh.
  const heartbeatTimer = setInterval(() => void writeState(), 60_000);

  setTimeout(() => notifyLocal(), 0);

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
    setState: (mutator) => setStateLocal(mutator),
    sendIntent: (intent) => {
      // Host applies its own intents locally (spectating host
      // addSpectator, lobby controls routed through dispatch).
      void (async () => {
        const { applyIntent } = await import("./realtime");
        setStateLocal((s) =>
          applyIntent(s, intent as unknown as import("./realtime").Intent),
        );
      })();
    },
    connectionCount: () => 1,
    reconnect: () => {},
    isConnected: () => !destroyed,
    destroy: () => {
      destroyed = true;
      clearInterval(intentTimer);
      clearInterval(heartbeatTimer);
      listeners.clear();
      const auth = hostAuth(code);
      hostSecrets.delete(code);
      void api("destroy", { code, ...auth }).catch(() => {});
    },
  };

  return session;
}

export async function joinGamePolling(
  code: string,
  myId: string,
  myName: string,
  opts: { asSpectator?: boolean } = {},
): Promise<PeerSession> {
  const listeners = new Set<(s: GameState) => void>();
  let destroyed = false;
  const seatToken = newSeatToken();
  let pendingReclaimRequestId: string | null = null;
  void myName;

  let state: GameState;
  try {
    const json = await api("get", { code, seatToken });
    // Host state is untrusted input (2026-12-18 audit #151): run the
    // same structural check the Realtime joiner applies.
    const { isPlausibleGameState } = await import("./realtime");
    if (!isPlausibleGameState(json.state, code)) {
      throw new Error("Game not found");
    }
    state = json.state as GameState;
  } catch {
    throw new Error("Game not found");
  }

  function notifyLocal() {
    if (state) for (const cb of listeners) cb(state);
  }

  async function pollState() {
    if (destroyed) return;
    try {
      const json = await api("get", { code, seatToken });
      const { isPlausibleGameState } = await import("./realtime");
      if (!isPlausibleGameState(json.state, code)) return;
      let newState = json.state as GameState;
      // A reclaim the host accepted is proven by the token binding.
      if (
        pendingReclaimRequestId &&
        typeof json.boundSeatId === "string" &&
        json.boundRole === "player"
      ) {
        const seat = newState.players.find((p) => p.id === json.boundSeatId);
        if (seat && !(newState as GameState & { reclaimAck?: unknown }).reclaimAck) {
          newState = {
            ...newState,
            reclaimAck: {
              requestId: pendingReclaimRequestId,
              playerId: seat.id,
              name: seat.name,
              seat: seat.seat ?? 1,
              at: Date.now(),
            },
          } as GameState;
        }
        pendingReclaimRequestId = null;
      }
      if (JSON.stringify(newState) !== JSON.stringify(state)) {
        state = newState;
        notifyLocal();
      }
    } catch {
      /* poll failed, retry next interval */
    }
  }

  const stateTimer = setInterval(pollState, POLL_STATE_MS);
  setTimeout(() => notifyLocal(), 0);

  const session: PeerSession = {
    meId: myId,
    code,
    isHost: false,
    subscribe: (cb) => {
      listeners.add(cb);
      if (state) cb(state);
      return () => listeners.delete(cb);
    },
    getState: () => state!,
    setState: (mutator) => {
      // Joiner optimistic update (host state will overwrite).
      if (!state) return;
      state = mutator(state);
      notifyLocal();
    },
    sendIntent: (intent) => {
      if (intent.kind === "reclaimSeat" && typeof intent.requestId === "string") {
        pendingReclaimRequestId = intent.requestId;
      }
      void api("sendIntent", { code, intent, seatToken }).catch(() => {});
    },
    connectionCount: () => 1,
    reconnect: () => void pollState(),
    isConnected: () => !destroyed,
    destroy: () => {
      destroyed = true;
      clearInterval(stateTimer);
      if (opts.asSpectator) {
        void api("sendIntent", {
          code,
          intent: { kind: "removeSpectator", spectatorId: myId },
          seatToken,
        }).catch(() => {});
      }
      listeners.clear();
    },
  };

  return session;
}
