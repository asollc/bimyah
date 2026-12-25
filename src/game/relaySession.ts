// Client session for server-authoritative relay rooms. Implements the
// same PeerSession interface as the legacy transports so routes and
// GameTable do not care which transport a room uses, except isRelay
// (no local host tick; chat on its own stream).
//
// Room membership still goes through the existing Supabase RPCs
// (create/join/rehost game room) so caps, public listing proof, and
// the rehost token keep one truth. The Worker derives the binding
// from that membership plus the verified account session.

import { supabase } from "@/integrations/supabase/client";
import type { Intent } from "./intents";
import { loadReentryCode, saveReentryCode } from "./reentry";
import {
  ensureRoomSession,
  loadRehostToken,
  memberTokenHash,
  newMemberToken,
  roomClient,
  roomRpc,
  saveRehostToken,
} from "./roomClient";
import type { PeerSession } from "./realtime";
import type { ChatChannel, ChatMessage, GameState } from "./types";
import { secureNumericCode } from "@/lib/secureId";

type ServerMessage =
  | { t: "state"; seq: number; state: GameState; you: { seatId: string | null; role: string } }
  | { t: "chat"; seq: number; message: ChatMessage }
  | { t: "chatHistory"; messages: Array<{ seq: number; message: ChatMessage }> }
  | { t: "ack"; clientSeq: number; stateSeq: number }
  | { t: "reject"; clientSeq: number; reason: string }
  | { t: "pong"; serverNow: number }
  | { t: "roomClosed"; reason: string };

async function accountToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

async function roomSessionToken(): Promise<string | null> {
  try {
    const { data } = await roomClient().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

function connectRelay(
  code: string,
  meId: string,
  isHost: boolean,
  memberToken: string,
  roomInstanceId: string | null = null,
): Promise<PeerSession> {
  return new Promise((resolve, reject) => {
    let state: GameState | null = null;
    let chat: ChatMessage[] = [];
    let lastChatSeq = 0;
    let clientSeq = 0;
    let destroyed = false;
    let settled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    const listeners = new Set<(s: GameState) => void>();
    const chatListeners = new Set<(m: ChatMessage[]) => void>();

    function notify() {
      if (state) for (const cb of listeners) cb(state);
    }
    function notifyChat() {
      for (const cb of chatListeners) cb(chat);
    }
    function sendRaw(payload: unknown) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    }

    const session: PeerSession = {
      meId,
      code,
      isHost,
      roomInstanceId,
      // Every participant carries their member token: host proof
      // for listing updates, participant proof for the heartbeat.
      memberToken,
      isRelay: true,
      subscribe: (cb) => {
        listeners.add(cb);
        if (state) cb(state);
        return () => listeners.delete(cb);
      },
      subscribeChat: (cb) => {
        chatListeners.add(cb);
        cb(chat);
        return () => chatListeners.delete(cb);
      },
      getChat: () => chat,
      sendChat: (channel: ChatChannel, text: string) => {
        sendRaw({ t: "chat", channel, text, clientSeq: ++clientSeq });
      },
      getState: () => state,
      setState: (mutator) => {
        if (!state) return;
        const next = mutator(state);
        // Host End Match closes the room on the server; everything
        // else setState does locally is optimistic display state the
        // next server snapshot overwrites.
        if (next.roomClosed && !state.roomClosed && isHost) {
          sendRaw({ t: "intent", intent: { kind: "closeRoom" }, clientSeq: ++clientSeq });
        }
        state = next;
        notify();
      },
      sendIntent: (intent: Intent) => {
        if (intent.kind === "chat") {
          session.sendChat?.(intent.message.channel, intent.message.text);
          return;
        }
        sendRaw({ t: "intent", intent, clientSeq: ++clientSeq });
      },
      connectionCount: () => (ws && ws.readyState === WebSocket.OPEN ? 1 : 0),
      reconnect: () => {
        if (!destroyed && (!ws || ws.readyState > WebSocket.OPEN)) void open();
      },
      isConnected: () => !!ws && ws.readyState === WebSocket.OPEN,
      destroy: () => {
        destroyed = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (pingTimer) clearInterval(pingTimer);
        try {
          ws?.close(1000, "client leaving");
        } catch {
          /* already gone */
        }
        listeners.clear();
        chatListeners.clear();
      },
    };

    async function open() {
      if (destroyed) return;
      const [roomJwt, acctJwt] = await Promise.all([
        roomSessionToken(),
        accountToken(),
      ]);
      if (!roomJwt) {
        if (!settled) reject(new Error("relay_no_room_session"));
        return;
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(
        `${proto}//${window.location.host}/api/relay/room/${code}`,
        [memberToken, roomJwt, acctJwt ?? "guest"],
      );
      ws = socket;
      socket.onmessage = (event) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.t === "state") {
          state = msg.state;
          const own = state.players.find((p) => p.id === meId);
          if (own?.reentryCode && loadReentryCode(code) !== own.reentryCode) {
            saveReentryCode(code, own.reentryCode, roomInstanceId);
          }
          notify();
          if (!settled) {
            settled = true;
            resolve(session);
          }
        } else if (msg.t === "chat") {
          if (msg.seq > lastChatSeq) {
            lastChatSeq = msg.seq;
            chat = [...chat, msg.message].slice(-50);
            notifyChat();
          }
        } else if (msg.t === "chatHistory") {
          for (const entry of msg.messages) {
            if (entry.seq > lastChatSeq) {
              lastChatSeq = entry.seq;
              chat = [...chat, entry.message].slice(-50);
            }
          }
          notifyChat();
        } else if (msg.t === "roomClosed") {
          if (state && !state.roomClosed) {
            state = { ...state, roomClosed: true };
            notify();
          }
        }
      };
      socket.onopen = () => {
        sendRaw({ t: "hello", lastStateSeq: 0, lastChatSeq });
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send("ping");
        }, 25_000);
      };
      socket.onclose = () => {
        if (pingTimer) clearInterval(pingTimer);
        if (destroyed) return;
        if (!settled) {
          settled = true;
          reject(new Error("relay_connect_failed"));
          return;
        }
        // Reconnect with the same membership; the object kept the
        // seat and state while we were gone.
        reconnectTimer = setTimeout(() => void open(), 1500);
      };
      socket.onerror = () => {
        try {
          socket.close();
        } catch {
          /* close handler runs the reconnect/fallback logic */
        }
      };
    }

    void open();
    setTimeout(() => {
      if (!settled) {
        settled = true;
        destroyed = true;
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
        reject(new Error("relay_connect_timeout"));
      }
    }, 12_000);
  });
}

/** Create a relay room. Returns null when relay is disabled or the
 *  create is refused, so the caller falls back to the legacy host
 *  transport with the same room code and membership. */
export async function hostRelayGame(
  initialState: GameState,
  hostId: string,
): Promise<PeerSession | null> {
  await ensureRoomSession();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = secureNumericCode(4);
    const memberToken = newMemberToken();
    const nextRehostToken = newMemberToken();
    const created = await roomRpc("create_game_room", {
      p_code: code,
      p_host_seat: hostId,
      p_token_hash: await memberTokenHash(memberToken),
      p_rehost_token_hash: await memberTokenHash(nextRehostToken),
    }).catch(() => null);
    if (!created?.ok) continue;
    saveRehostToken(code, nextRehostToken);
    const [roomJwt, acctJwt] = await Promise.all([
      roomSessionToken(),
      accountToken(),
    ]);
    const res = await fetch("/api/relay/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(roomJwt ? { "x-room-session": roomJwt } : {}),
        ...(acctJwt ? { Authorization: `Bearer ${acctJwt}` } : {}),
      },
      body: JSON.stringify({
        code,
        initialState: { ...initialState, id: code },
        hostSeatId: hostId,
        memberToken,
      }),
    }).catch(() => null);
    if (!res?.ok) return null;
    try {
      return await connectRelay(code, hostId, true, memberToken, created.instance_id ?? null);
    } catch {
      return null;
    }
  }
  return null;
}

/** Join a relay room if this code is one. Membership is established
 *  first; a 404/connect failure means legacy or Discord room and the
 *  caller falls through to those transports. */
export async function joinRelayGame(
  code: string,
  myId: string,
  opts: { asSpectator?: boolean } = {},
): Promise<PeerSession | null> {
  await ensureRoomSession();
  const memberToken = newMemberToken();
  const joined = await roomRpc("join_game_room", {
    p_code: code,
    p_role: opts.asSpectator ? "spectator" : "pending",
    p_seat_id: opts.asSpectator ? myId : null,
    p_token_hash: await memberTokenHash(memberToken),
  }).catch(() => null);
  if (!joined?.ok) return null;
  try {
    return await connectRelay(code, myId, false, memberToken, joined.instance_id ?? null);
  } catch {
    return null;
  }
}

/** Resume hosting a relay room after refresh/reconnect. The rehost
 *  token flow is unchanged; the object kept authoritative state, so
 *  the cached client state is only a fallback for legacy rooms. */
export async function rehostRelayGame(
  code: string,
  hostId: string,
): Promise<PeerSession | null> {
  await ensureRoomSession();
  const memberToken = newMemberToken();
  const nextRehostToken = newMemberToken();
  const stored = loadRehostToken(code);
  let resumed = null;
  if (stored) {
    resumed = await roomRpc("rehost_game_room", {
      p_code: code,
      p_host_seat: hostId,
      p_token_hash: await memberTokenHash(memberToken),
      // Raw token, digested server-side (#49).
      p_rehost_token_hash: stored,
      p_new_rehost_token_hash: await memberTokenHash(nextRehostToken),
    }).catch(() => null);
  }
  if (!resumed?.ok) {
    // Same-session resume (room session survived) goes through
    // create_game_room's host-uid match, as legacy rehost does.
    resumed = await roomRpc("create_game_room", {
      p_code: code,
      p_host_seat: hostId,
      p_token_hash: await memberTokenHash(memberToken),
      p_rehost_token_hash: await memberTokenHash(nextRehostToken),
    }).catch(() => null);
  }
  if (!resumed?.ok) return null;
  saveRehostToken(code, nextRehostToken);
  try {
    return await connectRelay(code, hostId, true, memberToken, resumed.instance_id ?? null);
  } catch {
    return null;
  }
}
