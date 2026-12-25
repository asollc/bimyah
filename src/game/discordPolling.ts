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
import type { ChatChannel, ChatMessage, GameState } from "./types";
import { secureNumericCode } from "@/lib/secureId";

export type Intent = {
  kind: string;
  [key: string]: unknown;
};

export type PeerSession = {
  meId: string;
  code: string;
  isHost: boolean;
  roomInstanceId?: string | null;
  memberToken?: string;
  isRelay?: boolean;
  subscribeChat?: (cb: (messages: ChatMessage[]) => void) => () => void;
  getChat?: () => ChatMessage[];
  sendChat?: (channel: ChatChannel, text: string) => void;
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

async function api(
  action: string,
  params: Record<string, unknown>,
  authToken?: string,
) {
  const res = await fetch("/api/discord/game", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({ action, ...params }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || "API failed");
  return json;
}

/** Prove seat account ownership to the server with our own Supabase
 *  JWT (#38), so match-result credit names only verified accounts.
 *  Best-effort: guests and expired sessions simply stay unverified. */
async function claimSeatAccount(code: string, seatToken: string) {
  try {
    const { supabase } = await import("@/integrations/supabase/client");
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return;
    await api("claimAccount", { code, seatToken }, token);
  } catch {
    /* unverified seats record without account credit */
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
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
  // Seat bindings this host has confirmed (#15): a bound intent is
  // applied only while its token hash still owns the seat, so
  // intents queued before a reclaim cannot execute as the new owner.
  const boundTokenBySeat = new Map<string, string>();
  // Last server-stamped get poll per seat (#14 reclaim liveness).
  let seatLiveness: Record<string, number> = {};
  let pollInFlight = false;

  // Write initial state via proxy. Reentry codes never leave the host
  // (findings 4/8/14); the authoritative copy stays in `state` here.
  const { stripReentryCodes } = await import("./realtime");
  const created = await api("create", { code, state: stripReentryCodes(state) });
  const roomInstanceId =
    typeof created.instanceId === "string" ? created.instanceId : null;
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
    reentryCode?: string,
  ): Promise<boolean> {
    if (typeof tokenHash !== "string") return false;
    try {
      await api("bindSeat", {
        code,
        ...hostAuth(code),
        seatId,
        tokenHash,
        accountId,
        ...(reentryCode ? { reentryCode } : {}),
      });
      boundTokenBySeat.set(seatId, tokenHash);
      await writeState();
      return true;
    } catch {
      /* joiner keeps the spectator view until the next bind retry */
      return false;
    }
  }

  // Bind and verify the host's own seat (#38): result credit for the
  // host account requires the same JWT proof as any joiner.
  void (async () => {
    const hostSeatToken = newSeatToken();
    const hostPlayer = state.players.find((pl) => pl.id === hostId);
    const bound = await bindSeat(
      await sha256Hex(hostSeatToken),
      hostId,
      hostPlayer?.accountId ?? null,
    );
    if (bound) await claimSeatAccount(code, hostSeatToken);
  })();

  async function pollIntents() {
    // No overlapping polls (#172): a slow poll must not race the next
    // interval tick into applying the same batch twice.
    if (destroyed || pollInFlight) return;
    pollInFlight = true;
    try {
      const json = await api("getIntents", { code, afterId: lastIntentId, ...hostAuth(code) });
      if (json.seatLiveness && typeof json.seatLiveness === "object") {
        seatLiveness = json.seatLiveness as Record<string, number>;
      }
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
            // One seat per token (#18): a token this host already
            // bound cannot seat a second player, even when both
            // intents were stamped unbound at send time.
            if (
              typeof _tokenHash === "string" &&
              [...boundTokenBySeat.values()].includes(_tokenHash) &&
              boundSeat !== intent.player.id
            ) {
              continue;
            }
            // Bind only a seat this intent actually created (#3): a
            // rejected addPlayer naming an existing seat must not
            // bind the sender's token to that seat.
            const wasSeated = state.players.some((p) => p.id === intent.player.id);
            const prev = state;
            state = applyRemoteIntent(state, intent, { senderKey });
            noteTransition(prev, state);
            const seated = state.players.find((p) => p.id === intent.player.id);
            if (seated && !wasSeated) {
              // Awaited (#15): later rows in this batch must already
              // see the confirmed binding. A failed bind rolls the
              // seat back (#18) instead of leaving an orphan seat
              // the unbound token can repeat from.
              const bound = await bindSeat(
                _tokenHash,
                seated.id,
                seated.accountId ?? null,
              );
              if (!bound) {
                state = {
                  ...state,
                  players: state.players.filter((pl) => pl.id !== seated.id),
                };
              }
            }
            continue;
          }
          if (intent.kind === "reclaimSeat") {
            // Already-bound players never reclaim (#6).
            if (_role === "player" && boundSeat) continue;
            const prev = state;
            const ackBefore = reclaimAckOf(state);
            state = applyRemoteIntent(state, intent, {
              senderKey,
              // Refuse reclaim of a seat whose bound token polled
              // recently (#14): the owner is still connected. The
              // legit owner retries once the old session is gone.
              seatConnected: (playerId) => {
                const seen = seatLiveness[playerId];
                return (
                  typeof seen === "number" && Date.now() - seen < 25_000
                );
              },
            });
            noteTransition(prev, state);
            const ack = reclaimAckOf(state);
            // Bind only on a fresh ack (#3), never a stale one.
            if (ack && ack.requestId === intent.requestId && ack !== ackBefore) {
              const seat = state.players.find((p) => p.id === ack.playerId);
              // Single-use reentry code (#14): rotate on reclaim and
              // deliver the fresh code only to the newly bound seat
              // token (bindSeat stores it; get returns it to that
              // token alone). Rotation lands locally only after the
              // bind succeeds, so a failed bind never strands the
              // owner on a dead code.
              const { generateReentryCode } = await import("./engine");
              const fresh = generateReentryCode(
                state.players
                  .filter((pl) => pl.id !== ack.playerId)
                  .map((pl) => pl.reentryCode ?? ""),
              );
              const bound = await bindSeat(
                _tokenHash,
                ack.playerId,
                seat?.accountId ?? null,
                fresh,
              );
              if (bound) {
                state = {
                  ...state,
                  players: state.players.map((pl) =>
                    pl.id === ack.playerId
                      ? { ...pl, reentryCode: fresh }
                      : pl,
                  ),
                };
              }
            }
            continue;
          }
          // Current-binding revalidation (#15): once this host has
          // confirmed a seat binding, intents stamped by a previous
          // holder of that seat are dropped, including later rows in
          // this same batch after a reclaim.
          if (
            boundSeat &&
            boundTokenBySeat.has(boundSeat) &&
            boundTokenBySeat.get(boundSeat) !== _tokenHash
          ) {
            continue;
          }
          if (intent.kind === "addSpectator") {
            if (_role !== "spectator" || boundSeat !== intent.spectator.id) continue;
            if (typeof _tokenHash === "string") {
              boundTokenBySeat.set(boundSeat, _tokenHash);
            }
          } else if (intent.kind === "removeSpectator") {
            if (_role !== "spectator" || boundSeat !== intent.spectatorId) continue;
            boundTokenBySeat.delete(boundSeat);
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
    } finally {
      pollInFlight = false;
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
    roomInstanceId,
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
  const chatListeners = new Set<(m: ChatMessage[]) => void>();
  let chat: ChatMessage[] = [];
  // Only relay rooms return a chat stream. Legacy Discord-hosted
  // rooms keep chat inside state, and subscribeChat must stay silent
  // there so the UI keeps reading state.chat.
  let relayChatSeen = false;
  let destroyed = false;
  const seatToken = newSeatToken();
  let pendingReclaimRequestId: string | null = null;
  let claimedSeatId: string | null = null;
  void myName;

  let state: GameState;
  let roomInstanceId: string | null = null;
  try {
    const json = await api("get", {
      code,
      seatToken,
      asSpectator: opts.asSpectator ?? false,
      spectatorId: myId,
    });
    if (Array.isArray(json.chat)) {
      relayChatSeen = true;
      chat = json.chat.map((c: { message: ChatMessage }) => c.message);
    }
    // Host state is untrusted input (2026-12-18 audit #151): run the
    // same structural check the Realtime joiner applies.
    const { isPlausibleGameState } = await import("./realtime");
    if (!isPlausibleGameState(json.state, code)) {
      throw new Error("Game not found");
    }
    state = json.state as GameState;
    roomInstanceId =
      typeof json.instanceId === "string" ? json.instanceId : null;
  } catch {
    throw new Error("Game not found");
  }

  function notifyLocal() {
    if (state) for (const cb of listeners) cb(state);
  }

  async function pollState() {
    if (destroyed) return;
    try {
      const json = await api("get", {
        code,
        seatToken,
        asSpectator: opts.asSpectator ?? false,
        spectatorId: myId,
      });
      if (Array.isArray(json.chat)) {
        relayChatSeen = true;
        const nextChat = json.chat.map(
          (c: { message: ChatMessage }) => c.message,
        ) as ChatMessage[];
        if (JSON.stringify(nextChat) !== JSON.stringify(chat)) {
          chat = nextChat;
          for (const cb of chatListeners) cb(chat);
        }
      }
      const { isPlausibleGameState } = await import("./realtime");
      if (!isPlausibleGameState(json.state, code)) return;
      let newState = json.state as GameState;
      // Rotated reentry code after a reclaim (#14): persist it so
      // the next reclaim uses the live code, not the spent one.
      if (
        typeof json.reentryCode === "string" &&
        /^[0-9]{4}$/.test(json.reentryCode)
      ) {
        const { loadReentryCode, saveReentryCode } = await import("./reentry");
        if (loadReentryCode(code) !== json.reentryCode) {
          saveReentryCode(
            code,
            json.reentryCode,
            typeof json.instanceId === "string" ? json.instanceId : roomInstanceId,
          );
        }
      }
      // Prove account ownership once bound as a player (#38).
      if (
        typeof json.boundSeatId === "string" &&
        json.boundRole === "player" &&
        claimedSeatId !== json.boundSeatId
      ) {
        claimedSeatId = json.boundSeatId;
        void claimSeatAccount(code, seatToken);
      }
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
    roomInstanceId,
    isRelay: true,
    subscribeChat: (cb) => {
      chatListeners.add(cb);
      if (relayChatSeen) cb(chat);
      return () => chatListeners.delete(cb);
    },
    getChat: () => chat,
    sendChat: (channel, text) => {
      void api("sendIntent", {
        code,
        seatToken,
        intent: {
          kind: "chat",
          message: { channel, text, authorId: myId },
        },
      }).catch(() => {});
    },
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
