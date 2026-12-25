// GameRoom Durable Object: one per relay room, server-authoritative.
//
// Hibernation rules honored here:
// - ctx.acceptWebSocket (never ws.accept), binding in the attachment.
// - No setInterval/setTimeout. One storage alarm for the next engine
//   deadline or room expiry; idle rooms hibernate and cost nothing.
// - setWebSocketAutoResponse for ping/pong so liveness never wakes us.
// - Snapshot persisted to storage on every commit before broadcast, so
//   eviction mid-match loses nothing already acknowledged.

import { DurableObject } from "cloudflare:workers";
import { RoomCore, type CoreEvent, type RoomSnapshot } from "./roomCore";
import type { Binding, ClientMessage, ServerMessage } from "./protocol";
import type { GameState } from "../game/types";
import { matchResultSeats } from "../game/intents";

export interface RelayEnv {
  GAME_ROOM: DurableObjectNamespace;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  RELAY_ENABLED?: string;
}

type RoomMeta = {
  code: string;
  instanceId: string;
  expiresAt: number;
};

const SNAPSHOT_KEY = "room-snapshot-v1";
const META_KEY = "room-meta-v1";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export class GameRoom extends DurableObject<RelayEnv> {
  private core: RoomCore | null = null;
  private meta: RoomMeta | null = null;
  private pendingMirrors: Promise<void>[] = [];

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  private async load(): Promise<RoomCore | null> {
    if (this.core) return this.core;
    const [snap, meta] = await Promise.all([
      this.ctx.storage.get<RoomSnapshot>(SNAPSHOT_KEY),
      this.ctx.storage.get<RoomMeta>(META_KEY),
    ]);
    if (!snap || !meta) return null;
    this.meta = meta;
    this.core = RoomCore.restore(snap);
    this.wire(this.core);
    return this.core;
  }

  private wire(core: RoomCore): void {
    core.onEvent = (e: CoreEvent) => {
      if (e.kind === "chat") {
        this.sendAll({ t: "chat", seq: e.seq, message: e.message });
      }
      if (e.kind === "matchWon") {
        this.pendingMirrors.push(this.recordResult(e.state, e.durationMs));
      }
      if (e.kind === "seatBound") {
        this.pendingMirrors.push(this.mirrorSeatBinding(e));
      }
    };
  }

  private async drainMirrors(): Promise<void> {
    const pending = this.pendingMirrors;
    this.pendingMirrors = [];
    await Promise.allSettled(pending);
  }

  private serviceHeaders(): Record<string, string> {
    return {
      apikey: this.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${this.env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    };
  }

  /** Server records the result from its own authoritative state, with
   *  verified account ids. Idempotent on (code, match, instance). */
  private async recordResult(state: GameState, durationMs: number | null): Promise<void> {
    if (!this.meta) return;
    try {
      await fetch(`${this.env.SUPABASE_URL}/rest/v1/game_match_results`, {
        method: "POST",
        headers: {
          ...this.serviceHeaders(),
          Prefer: "resolution=ignore-duplicates,return=minimal",
        },
        body: JSON.stringify({
          code: this.meta.code,
          match_number: state.matchNumber,
          winner_seat: state.winnerId,
          champion_seat: state.championId ?? null,
          mode: state.mode,
          point_limit: state.mode === "tournament" ? (state.pointLimit ?? null) : null,
          duration_ms: durationMs,
          seats: matchResultSeats(state),
          recorded_by: null,
          room_instance_id: this.meta.instanceId,
        }),
      });
    } catch {
      /* recording must never break the win screen; core keeps the
         recordedMatches guard and the client challenge report still
         derives from whatever record exists */
    }
  }

  /** Mirror seat bindings into game_room_members so public listing,
   *  proof-of-hosting, and membership probes keep one truth. Poll
   *  bindings have no member row and are skipped. */
  private async mirrorSeatBinding(e: {
    memberId: string;
    seatId: string;
    accountId: string | null;
  }): Promise<void> {
    if (!this.meta || e.memberId.startsWith("poll:")) return;
    try {
      const base = `${this.env.SUPABASE_URL}/rest/v1/game_room_members`;
      // Clear any other member holding this seat, then bind this one.
      await fetch(
        `${base}?code=eq.${this.meta.code}&seat_id=eq.${encodeURIComponent(e.seatId)}&auth_uid=neq.${e.memberId}`,
        {
          method: "PATCH",
          headers: this.serviceHeaders(),
          body: JSON.stringify({ seat_id: null, role: "pending", account_id: null }),
        },
      );
      await fetch(`${base}?code=eq.${this.meta.code}&auth_uid=eq.${e.memberId}`, {
        method: "PATCH",
        headers: this.serviceHeaders(),
        body: JSON.stringify({
          seat_id: e.seatId,
          role: e.seatId === this.core?.hostSeatId ? "host" : "player",
          account_id: e.accountId,
        }),
      });
    } catch {
      /* membership mirror is best-effort; the object is authority */
    }
  }

  /** Internal HTTP entry. The Worker relay handler authenticates
   *  clients and forwards with a server-derived binding header it sets
   *  itself; client copies of that header are stripped at the edge.
   *  Poll actions arrive from the Discord API route with a seat token. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.endsWith("/create") && request.method === "POST") {
      const body = (await request.json()) as {
        code: string;
        instanceId: string;
        expiresAt: number;
        initialState: GameState;
        hostSeatId: string;
      };
      const existing = await this.load();
      if (existing) return Response.json({ ok: false, reason: "exists" }, { status: 409 });
      this.meta = { code: body.code, instanceId: body.instanceId, expiresAt: body.expiresAt };
      this.core = new RoomCore(
        { ...body.initialState, id: body.code, chat: undefined },
        body.hostSeatId,
      );
      this.wire(this.core);
      await this.persist();
      await this.armAlarm();
      return Response.json({ ok: true });
    }

    if (url.pathname.endsWith("/exists")) {
      const core = await this.load();
      return Response.json({ ok: !!core });
    }

    if (url.pathname.endsWith("/poll") && request.method === "POST") {
      return this.handlePoll(request);
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const binding = JSON.parse(
      request.headers.get("x-relay-binding") ?? "null",
    ) as Binding | null;
    if (!binding) return new Response("unauthenticated", { status: 401 });
    const core = await this.load();
    if (!core) return new Response("room not found", { status: 404 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(binding);
    core.onConnect(binding);
    await this.persistAndBroadcast();
    this.send(server, {
      t: "state",
      seq: core.stateSeq,
      state: core.viewFor(binding),
      you: { seatId: binding.seatId, role: binding.role },
    });
    this.send(server, { t: "chatHistory", messages: core.chat });
    await this.armAlarm();
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  /** Discord Activity polling adapter: same authority, HTTP transport.
   *  Seat token identifies the binding; the object stores poll
   *  bindings in its snapshot. Chat returns as its own field, never
   *  inside state. */
  private async handlePoll(request: Request): Promise<Response> {
    const core = await this.load();
    if (!core) return Response.json({ ok: false, reason: "not_found" }, { status: 404 });
    const body = (await request.json()) as {
      action: "get" | "sendIntent";
      seatToken?: string;
      asSpectator?: boolean;
      spectatorId?: string;
      intent?: Record<string, unknown>;
    };
    const token = typeof body.seatToken === "string" ? body.seatToken : "";
    if (token.length < 16 || token.length > 128) {
      return Response.json({ ok: false, reason: "invalid_token" }, { status: 401 });
    }
    const memberId = `poll:${await sha256Hex(token)}`;
    let binding = core.pollBindings[memberId];
    if (!binding) {
      binding = {
        memberId,
        role: body.asSpectator ? "spectator" : "pending",
        seatId: body.asSpectator && body.spectatorId ? body.spectatorId : null,
        accountId: null,
        transport: "discord-poll",
      };
      core.pollBindings[memberId] = binding;
    }

    if (body.action === "sendIntent" && body.intent) {
      const intent = body.intent as { kind?: string; message?: { channel?: string; text?: string } };
      let reject: string | null;
      if (intent.kind === "chat" && intent.message) {
        reject = core.handleChat(
          binding,
          intent.message.channel === "spectator" ? "spectator" : "match",
          intent.message.text ?? "",
        );
      } else {
        reject = core.handleIntent(binding, body.intent as never);
      }
      core.pollBindings[memberId] = binding;
      await this.drainMirrors();
      await this.persistAndBroadcast();
      await this.armAlarm();
      return Response.json({ ok: !reject, reason: reject ?? undefined });
    }

    core.onConnect(binding);
    await this.persistAndBroadcast();
    return Response.json({
      ok: true,
      state: core.viewFor(binding),
      chat: core.chat,
      boundSeatId: binding.seatId,
      boundRole: binding.role,
    });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const binding = ws.deserializeAttachment() as Binding | null;
    const core = await this.load();
    if (!core || !binding) return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (msg.t === "ping") return;
    if (msg.t === "hello") {
      this.send(ws, {
        t: "state",
        seq: core.stateSeq,
        state: core.viewFor(binding),
        you: { seatId: binding.seatId, role: binding.role },
      });
      this.send(ws, {
        t: "chatHistory",
        messages: core.chat.filter((c) => c.seq > msg.lastChatSeq),
      });
      return;
    }
    if (msg.t === "chat") {
      const reject = core.handleChat(binding, msg.channel, msg.text);
      await this.persist();
      this.send(
        ws,
        reject
          ? { t: "reject", clientSeq: msg.clientSeq, reason: reject }
          : { t: "ack", clientSeq: msg.clientSeq, stateSeq: core.stateSeq },
      );
      return;
    }
    if (msg.t === "intent") {
      const reject = core.handleIntent(binding, msg.intent);
      ws.serializeAttachment(binding);
      await this.drainMirrors();
      await this.persistAndBroadcast();
      this.send(
        ws,
        reject
          ? { t: "reject", clientSeq: msg.clientSeq, reason: reject }
          : { t: "ack", clientSeq: msg.clientSeq, stateSeq: core.stateSeq },
      );
      if (core.state.roomClosed) {
        await this.closeRoomNow();
        return;
      }
      await this.armAlarm();
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const binding = ws.deserializeAttachment() as Binding | null;
    const core = await this.load();
    if (core && binding) {
      core.onDisconnect(binding);
      await this.persistAndBroadcast();
      await this.armAlarm();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    const core = await this.load();
    if (!core || !this.meta) return;
    if (Date.now() >= this.meta.expiresAt) {
      for (const ws of this.ctx.getWebSockets()) {
        this.send(ws, { t: "roomClosed", reason: "expired" });
        try {
          ws.close(1000, "room expired");
        } catch {
          /* already gone */
        }
      }
      await this.ctx.storage.deleteAll();
      this.core = null;
      this.meta = null;
      return;
    }
    core.tick();
    await this.drainMirrors();
    await this.persistAndBroadcast();
    await this.armAlarm();
  }

  private async closeRoomNow(): Promise<void> {
    if (this.meta) {
      try {
        await fetch(
          `${this.env.SUPABASE_URL}/rest/v1/game_rooms?code=eq.${this.meta.code}`,
          {
            method: "PATCH",
            headers: this.serviceHeaders(),
            body: JSON.stringify({ expires_at: new Date().toISOString() }),
          },
        );
      } catch {
        /* expiry cleanup will reap the row */
      }
    }
    for (const ws of this.ctx.getWebSockets()) {
      this.send(ws, { t: "roomClosed", reason: "host-closed" });
      try {
        ws.close(1000, "room closed");
      } catch {
        /* already gone */
      }
    }
    await this.ctx.storage.deleteAll();
    this.core = null;
    this.meta = null;
  }

  private async armAlarm(): Promise<void> {
    if (!this.core || !this.meta) return;
    const deadline = this.core.nextDeadlineMs();
    const at = Math.min(deadline ?? this.meta.expiresAt, this.meta.expiresAt);
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 10));
  }

  private async persist(): Promise<void> {
    if (!this.core || !this.meta) return;
    await Promise.all([
      this.ctx.storage.put(SNAPSHOT_KEY, this.core.snapshot()),
      this.ctx.storage.put(META_KEY, this.meta),
    ]);
  }

  private async persistAndBroadcast(): Promise<void> {
    await this.persist();
    const core = this.core;
    if (!core) return;
    for (const ws of this.ctx.getWebSockets()) {
      const binding = ws.deserializeAttachment() as Binding | null;
      if (!binding) continue;
      this.send(ws, {
        t: "state",
        seq: core.stateSeq,
        state: core.viewFor(binding),
        you: { seatId: binding.seatId, role: binding.role },
      });
    }
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket gone; close handler marks the seat disconnected */
    }
  }

  private sendAll(msg: ServerMessage): void {
    for (const ws of this.ctx.getWebSockets()) this.send(ws, msg);
  }
}
