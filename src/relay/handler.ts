// Worker-side relay routes. Authenticates clients and derives the
// binding the Durable Object trusts. Client-supplied binding headers
// are never read; the only binding the object sees is set here.
//
// Routes:
// - POST /api/relay/create        create a relay room (host only)
// - GET  /api/relay/room/<code>   WebSocket upgrade for a relay room
// - POST /api/relay/poll/<code>   Discord polling adapter (internal
//                                 callers in this Worker only, via the
//                                 discord game route fallback)
//
// Auth: anonymous room session JWT (x-room-session header, or second
// WebSocket subprotocol) plus member token; optional account JWT
// (Authorization header, or third subprotocol). Verified account id is
// the only accountId a relay seat can carry.

import { isPlausibleGameState } from "../game/intents";
import type { GameState } from "../game/types";
import type { RelayEnv } from "./GameRoom";
import type { Binding } from "./protocol";

const CODE_RE = /^[0-9]{4}$/;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifySupabaseUser(
  env: RelayEnv,
  token: string,
): Promise<string | null> {
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: env.SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return null;
    const user = (await res.json()) as { id?: string };
    return typeof user.id === "string" ? user.id : null;
  } catch {
    return null;
  }
}

type RoomRow = {
  code: string;
  instance_id: string;
  host_seat_id: string | null;
  expires_at: string;
  created_at: string;
};
type MemberRow = {
  auth_uid: string;
  role: string;
  seat_id: string | null;
  token_hash: string | null;
  account_id: string | null;
};

async function serviceGet<T>(env: RelayEnv, path: string): Promise<T | null> {
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function loadRoom(env: RelayEnv, code: string): Promise<RoomRow | null> {
  const rows = await serviceGet<RoomRow[]>(
    env,
    `game_rooms?code=eq.${code}&select=code,instance_id,host_seat_id,expires_at,created_at`,
  );
  const room = rows?.[0];
  if (!room || new Date(room.expires_at).getTime() <= Date.now()) return null;
  return room;
}

function roomStub(env: RelayEnv, room: RoomRow): DurableObjectStub {
  return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(`${room.code}:${room.instance_id}`));
}

type AuthInput = {
  roomSessionToken: string | null;
  memberToken: string | null;
  accountToken: string | null;
};

async function deriveBinding(
  env: RelayEnv,
  room: RoomRow,
  auth: AuthInput,
): Promise<Binding | null> {
  if (!auth.roomSessionToken || !auth.memberToken) return null;
  if (auth.memberToken.length < 16 || auth.memberToken.length > 128) return null;
  const anonUid = await verifySupabaseUser(env, auth.roomSessionToken);
  if (!anonUid) return null;
  let accountId: string | null = null;
  if (auth.accountToken) {
    accountId = await verifySupabaseUser(env, auth.accountToken);
    if (!accountId) return null;
  }
  const members = await serviceGet<MemberRow[]>(
    env,
    `game_room_members?code=eq.${room.code}&auth_uid=eq.${anonUid}&select=auth_uid,role,seat_id,token_hash,account_id`,
  );
  const member = members?.[0];
  if (!member || !member.token_hash) return null;
  if (member.token_hash !== (await sha256Hex(auth.memberToken))) return null;
  const role = (["host", "player", "pending", "spectator"].includes(member.role)
    ? member.role
    : "pending") as Binding["role"];
  return {
    memberId: anonUid,
    role,
    seatId: member.seat_id,
    accountId,
    transport: "web",
  };
}

export async function handleRelayRequest(
  request: Request,
  env: RelayEnv,
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/api/relay/create" && request.method === "POST") {
    if (env.RELAY_ENABLED !== "1") {
      return Response.json({ ok: false, reason: "disabled" }, { status: 503 });
    }
    const body = (await request.json().catch(() => null)) as {
      code?: string;
      initialState?: GameState;
      hostSeatId?: string;
      memberToken?: string;
    } | null;
    if (!body?.code || !CODE_RE.test(body.code) || !body.initialState || !body.hostSeatId) {
      return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
    }
    const room = await loadRoom(env, body.code);
    if (!room) return Response.json({ ok: false, reason: "room_not_found" }, { status: 404 });
    const binding = await deriveBinding(env, room, {
      roomSessionToken: request.headers.get("x-room-session"),
      memberToken: body.memberToken ?? null,
      accountToken: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null,
    });
    if (!binding || binding.role !== "host" || binding.seatId !== body.hostSeatId) {
      return Response.json({ ok: false, reason: "not_host" }, { status: 403 });
    }
    const initial: GameState = { ...body.initialState, id: body.code, chat: undefined };
    if (!isPlausibleGameState(initial, body.code)) {
      return Response.json({ ok: false, reason: "invalid_state" }, { status: 400 });
    }
    // Initial seats may only be the host and bots. Anyone else joins
    // through the object under their own binding.
    for (const p of initial.players) {
      if (!p.isBot && p.id !== body.hostSeatId) {
        return Response.json({ ok: false, reason: "invalid_state" }, { status: 400 });
      }
      p.accountId = p.id === body.hostSeatId ? binding.accountId : null;
      if (p.isBot) p.accountId = null;
    }
    initial.hostId = body.hostSeatId;
    const expiresAt = Math.min(
      new Date(room.expires_at).getTime(),
      new Date(room.created_at).getTime() + 24 * 60 * 60 * 1000,
    );
    const stub = roomStub(env, room);
    return stub.fetch("https://relay.internal/create", {
      method: "POST",
      body: JSON.stringify({
        code: body.code,
        instanceId: room.instance_id,
        expiresAt,
        initialState: initial,
        hostSeatId: body.hostSeatId,
      }),
    });
  }

  const wsMatch = /^\/api\/relay\/room\/([0-9]{4})$/.exec(url.pathname);
  if (wsMatch && request.headers.get("Upgrade") === "websocket") {
    const room = await loadRoom(env, wsMatch[1]);
    if (!room) return new Response("room not found", { status: 404 });
    // Subprotocols carry credentials because browsers cannot set
    // headers on a WebSocket upgrade: [memberToken, roomSessionJwt,
    // accountJwtOrGuest]. They are consumed here and never forwarded.
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const binding = await deriveBinding(env, room, {
      memberToken: protocols[0] ?? null,
      roomSessionToken: protocols[1] ?? null,
      accountToken: protocols[2] && protocols[2] !== "guest" ? protocols[2] : null,
    });
    if (!binding) return new Response("unauthenticated", { status: 401 });
    const stub = roomStub(env, room);
    const headers = new Headers();
    headers.set("Upgrade", "websocket");
    headers.set("x-relay-binding", JSON.stringify(binding));
    const res = await stub.fetch("https://relay.internal/ws", { headers });
    if (res.status === 101 && protocols[0]) {
      const out = new Response(null, {
        status: 101,
        webSocket: (res as unknown as { webSocket: WebSocket }).webSocket,
      } as ResponseInit);
      out.headers.set("Sec-WebSocket-Protocol", protocols[0]);
      return out;
    }
    return res;
  }

  const pollMatch = /^\/api\/relay\/poll\/([0-9]{4})$/.exec(url.pathname);
  if (pollMatch && request.method === "POST") {
    // Only the discord game route in this same Worker calls this, and
    // it does so through the stub directly. External calls are refused
    // so seat tokens cannot be probed against relay rooms here.
    return new Response("not found", { status: 404 });
  }

  return new Response("not found", { status: 404 });
}

/** Forward a Discord polling action to the relay room for a code, if
 *  one exists. Called by the discord game route as a fallback when no
 *  discord_games row exists. Returns null when there is no relay room. */
export async function relayPoll(
  env: RelayEnv,
  code: string,
  body: Record<string, unknown>,
): Promise<Response | null> {
  if (!CODE_RE.test(code)) return null;
  const room = await loadRoom(env, code);
  if (!room) return null;
  const stub = roomStub(env, room);
  const exists = await stub.fetch("https://relay.internal/exists");
  const json = (await exists.json().catch(() => null)) as { ok?: boolean } | null;
  if (!json?.ok) return null;
  return stub.fetch("https://relay.internal/poll", {
    method: "POST",
    body: JSON.stringify(body),
  });
}
