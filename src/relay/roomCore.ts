// Transport-agnostic authoritative room core.
//
// This is the part that moved from the host's browser into the Durable
// Object. It wraps the engine/bot/redaction and the shared intent gate
// in src/game/intents.ts.
//
// Differences from today, by design:
// - The actor is the server-derived Binding, never a payload id.
// - Chat never enters GameState. It is a separate sequenced log here.
// - Host-only lifecycle intents are accepted only from the host
//   binding, and replaceState is accepted from nobody.
// - Timers are deadline-driven (nextDeadlineMs) so the object can set
//   one alarm and hibernate between events instead of setInterval.

import {
  tickCountdown,
  tickFreeCardHolds,
  tickHolds,
  tickIdle,
  tickInactive,
  markDisconnected,
  markReconnected,
  generateReentryCode,
} from "../game/engine";
import { createBotMemory, stepBots } from "../game/bot";

type BotMemory = ReturnType<typeof createBotMemory>;
import { redactStateForViewer } from "../game/redactState";
import {
  applyIntent,
  applyRemoteIntent,
  gateRemoteIntent,
  reclaimAckOf,
  type Intent,
} from "../game/intents";
import type { ChatMessage, GameState } from "../game/types";
import type { Binding } from "./protocol";

const HOST_ONLY_KINDS = new Set([
  "forceStart",
  "playAgain",
  "nextMatch",
  "newTournament",
  "addBot",
  "removeBot",
]);
const CHAT_CAP = 50;
const CHAT_MAX_LEN = 500;

export type CoreEvent =
  | { kind: "stateChanged"; seq: number }
  | { kind: "chat"; seq: number; message: ChatMessage }
  | { kind: "matchWon"; matchNumber: number; winnerId: string; state: GameState; durationMs: number | null }
  | { kind: "seatBound"; memberId: string; seatId: string; accountId: string | null };

export type RoomSnapshot = {
  version: 1;
  state: GameState; // chat stripped
  chat: Array<{ seq: number; message: ChatMessage }>;
  stateSeq: number;
  chatSeq: number;
  hostSeatId: string | null;
  recordedMatches: number[];
  playingStartedAt: number | null;
  botMemory: unknown;
  pollBindings?: Record<string, Binding>;
};

function encodeBotMemory(mem: BotMemory): unknown {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mem)) {
    if (v instanceof Map) {
      out[k] = [...v.entries()].map(([mk, mv]) => [
        mk,
        mv instanceof Map ? { __map: [...mv.entries()] } : mv,
      ]);
    } else if (v instanceof Set) {
      out[k] = { __set: [...v] };
    }
  }
  return out;
}

function decodeBotMemory(raw: unknown): BotMemory {
  const mem = createBotMemory();
  if (!raw || typeof raw !== "object") return mem;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const target = (mem as unknown as Record<string, unknown>)[k];
    if (target instanceof Map && Array.isArray(v)) {
      for (const [mk, mv] of v as Array<[string, unknown]>) {
        target.set(
          mk,
          mv && typeof mv === "object" && "__map" in (mv as object)
            ? new Map((mv as { __map: Array<[string, unknown]> }).__map)
            : mv,
        );
      }
    } else if (target instanceof Set && v && typeof v === "object" && "__set" in (v as object)) {
      for (const item of (v as { __set: string[] }).__set) target.add(item);
    }
  }
  return mem;
}

export class RoomCore {
  state: GameState;
  hostSeatId: string | null;
  stateSeq = 0;
  chatSeq = 0;
  chat: Array<{ seq: number; message: ChatMessage }> = [];
  private botMemory: BotMemory = createBotMemory();
  private recordedMatches = new Set<number>();
  pollBindings: Record<string, Binding> = {};
  private playingStartedAt: number | null = null;
  onEvent: (e: CoreEvent) => void = () => {};

  constructor(initial: GameState, hostSeatId: string | null) {
    this.state = { ...initial, chat: undefined };
    this.hostSeatId = hostSeatId ?? initial.hostId ?? null;
  }

  static restore(snap: RoomSnapshot): RoomCore {
    const core = new RoomCore(snap.state, snap.hostSeatId);
    core.chat = snap.chat;
    core.stateSeq = snap.stateSeq;
    core.chatSeq = snap.chatSeq;
    core.recordedMatches = new Set(snap.recordedMatches);
    core.playingStartedAt = snap.playingStartedAt;
    core.botMemory = decodeBotMemory(snap.botMemory);
    core.pollBindings = snap.pollBindings ?? {};
    return core;
  }

  snapshot(): RoomSnapshot {
    return {
      version: 1,
      state: { ...this.state, chat: undefined },
      chat: this.chat,
      stateSeq: this.stateSeq,
      chatSeq: this.chatSeq,
      hostSeatId: this.hostSeatId,
      recordedMatches: [...this.recordedMatches],
      playingStartedAt: this.playingStartedAt,
      botMemory: encodeBotMemory(this.botMemory),
      pollBindings: this.pollBindings,
    };
  }

  /** Redacted copy for one viewer. Chat is never present. The seat's
   *  own reentry code rides only its own copy, as today. */
  viewFor(binding: Binding): GameState {
    const seatId = binding.role === "spectator" || binding.role === "pending"
      ? null
      : binding.seatId;
    const copy = redactStateForViewer(this.state, seatId);
    copy.chat = undefined;
    if (seatId) {
      const own = this.state.players.find((p) => p.id === seatId);
      if (own?.reentryCode) {
        copy.players = copy.players.map((p) =>
          p.id === seatId ? { ...p, reentryCode: own.reentryCode } : p,
        );
      }
    }
    return copy;
  }

  private commit(next: GameState): boolean {
    if (next === this.state) return false;
    const prev = this.state;
    this.state = { ...next, chat: undefined };
    this.stateSeq++;
    if (next.status === "playing" && prev.status !== "playing") {
      this.playingStartedAt = Date.now();
    }
    if (
      next.status === "won" &&
      prev.status !== "won" &&
      next.winnerId &&
      !this.recordedMatches.has(next.matchNumber)
    ) {
      this.recordedMatches.add(next.matchNumber);
      this.onEvent({
        kind: "matchWon",
        matchNumber: next.matchNumber,
        winnerId: next.winnerId,
        state: this.state,
        durationMs: this.playingStartedAt ? Date.now() - this.playingStartedAt : null,
      });
    }
    this.onEvent({ kind: "stateChanged", seq: this.stateSeq });
    return true;
  }

  /** Apply one client intent under its server-derived binding.
   *  Returns a reject reason, or null when accepted (including
   *  accepted-but-no-op, matching today's silent-drop behavior for
   *  gameplay intents; the ack still advances the client). */
  handleIntent(binding: Binding, rawIntent: Intent): string | null {
    if (!rawIntent || typeof rawIntent !== "object") return "malformed";
    const kind = (rawIntent as { kind?: unknown }).kind;
    if (typeof kind !== "string") return "malformed";
    if (kind === "replaceState" || kind === "markDisconnected" || kind === "markReconnected") {
      return "forbidden";
    }
    if (kind === "chat") return "chat-is-separate";
    if (kind === "closeRoom") {
      if (binding.role !== "host" || binding.seatId !== this.hostSeatId) return "host-only";
      this.commit({ ...this.state, roomClosed: true });
      return null;
    }

    // Rewrite the actor to the bound seat. A payload naming anyone
    // else is a forgery attempt, not a routing hint.
    const intent = { ...(rawIntent as Record<string, unknown>) } as Record<string, unknown>;
    if (HOST_ONLY_KINDS.has(kind)) {
      if (binding.role !== "host" || binding.seatId !== this.hostSeatId) {
        return "host-only";
      }
      return this.commit(applyIntent(this.state, intent as unknown as Intent))
        ? null
        : null;
    }

    if (kind === "addPlayer") {
      if (binding.role === "spectator") return "spectator-cannot-seat";
      const player = intent.player as Record<string, unknown> | null;
      if (!player || typeof player.id !== "string") return "malformed";
      if (binding.seatId && binding.seatId !== player.id) return "seat-mismatch";
      if (this.state.hostId && player.id === this.state.hostId && binding.role !== "host") {
        return "host-seat-claim";
      }
      // accountId is server-derived. Guests get null, signed-in
      // players get their verified account, nobody gets to claim one.
      player.accountId = binding.accountId;
      const wasSeated = this.state.players.some((p) => p.id === player.id);
      if (!gateRemoteIntent(this.state, intent as unknown as Intent)) return "gated";
      this.commit(applyRemoteIntent(this.state, intent as unknown as Intent));
      const seated = this.state.players.find((p) => p.id === player.id);
      if (seated && !wasSeated) {
        binding.role = binding.role === "host" ? "host" : "player";
        binding.seatId = seated.id;
        this.onEvent({
          kind: "seatBound",
          memberId: binding.memberId,
          seatId: seated.id,
          accountId: binding.accountId,
        });
      }
      return null;
    }

    if (kind === "reclaimSeat") {
      if ((binding.role === "player" || binding.role === "host") && binding.seatId) {
        return "already-bound";
      }
      const before = reclaimAckOf(this.state);
      if (!gateRemoteIntent(this.state, intent as unknown as Intent)) return "gated";
      this.commit(
        applyRemoteIntent(this.state, intent as unknown as Intent, {
          senderKey: binding.memberId,
          rotateReentry: false,
        }),
      );
      const ack = reclaimAckOf(this.state);
      if (ack && ack !== before) {
        binding.role = ack.playerId === this.hostSeatId ? "host" : "player";
        binding.seatId = ack.playerId;
        // Rotate the spent code now that the seat is bound, as today.
        const fresh = generateReentryCode(
          this.state.players.filter((p) => p.id !== ack.playerId).map((p) => p.reentryCode ?? ""),
        );
        this.commit({
          ...this.state,
          players: this.state.players.map((p) =>
            p.id === ack.playerId ? { ...p, reentryCode: fresh } : p,
          ),
        });
        this.onEvent({
          kind: "seatBound",
          memberId: binding.memberId,
          seatId: ack.playerId,
          accountId: binding.accountId,
        });
        return null;
      }
      return "reclaim-refused";
    }

    if (kind === "addSpectator" || kind === "removeSpectator") {
      const spectatingHost = binding.role === "host" && binding.seatId === this.hostSeatId;
      if ((binding.role !== "spectator" && !spectatingHost) || !binding.seatId) return "spectator-only";
      if (kind === "addSpectator") {
        const spec = intent.spectator as Record<string, unknown> | null;
        if (!spec || spec.id !== binding.seatId) return "seat-mismatch";
        spec.accountId = binding.accountId;
      } else if (intent.spectatorId !== binding.seatId) {
        return "seat-mismatch";
      }
      if (!gateRemoteIntent(this.state, intent as unknown as Intent)) return "gated";
      this.commit(applyRemoteIntent(this.state, intent as unknown as Intent));
      return null;
    }

    // Seated-player gameplay and identity intents.
    if (binding.role !== "player" && binding.role !== "host") return "not-seated";
    if (!binding.seatId) return "not-seated";
    if ("playerId" in intent) intent.playerId = binding.seatId;
    if ("viewerId" in intent) intent.viewerId = binding.seatId;
    if (kind === "identifyPlayer") {
      const identity = intent.identity as Record<string, unknown> | null;
      if (identity) identity.accountId = binding.accountId;
    }
    if (!gateRemoteIntent(this.state, intent as unknown as Intent)) return "gated";
    this.commit(
      applyRemoteIntent(this.state, intent as unknown as Intent, {
        senderKey: binding.memberId,
      }),
    );
    return null;
  }

  /** Chat on its own stream. Author identity comes from the binding
   *  and the state record, never the payload. */
  handleChat(binding: Binding, channel: "match" | "spectator", text: string): string | null {
    const clean = typeof text === "string" ? text.slice(0, CHAT_MAX_LEN) : "";
    if (!clean.trim()) return "empty";
    const authorPlayer = binding.seatId
      ? this.state.players.find((p) => p.id === binding.seatId && !p.isBot)
      : undefined;
    const authorSpec = authorPlayer
      ? undefined
      : (this.state.spectators ?? []).find((s) => s.id === binding.seatId);
    if (!authorPlayer && !authorSpec) return "not-in-room";
    if (authorPlayer && binding.role !== "player" && binding.role !== "host") return "role";
    if (!authorPlayer && binding.role !== "spectator" && binding.role !== "host") return "role";
    const message: ChatMessage = {
      id: `m_${Date.now().toString(36)}_${(++this.chatSeq).toString(36)}`,
      channel: authorPlayer && channel !== "spectator" ? "match" : "spectator",
      authorId: authorPlayer?.id ?? authorSpec!.id,
      authorAccountId: binding.accountId,
      authorName: authorPlayer?.name ?? authorSpec!.name,
      avatarUrl: authorPlayer?.avatarUrl ?? authorSpec?.avatarUrl ?? null,
      color: authorPlayer?.color ?? null,
      isSpectator: !authorPlayer,
      text: clean,
      ts: Date.now(),
    };
    this.chat = [...this.chat, { seq: this.chatSeq, message }].slice(-CHAT_CAP);
    this.onEvent({ kind: "chat", seq: this.chatSeq, message });
    return null;
  }

  /** Connection lifecycle, driven by the object, not by intents. */
  onConnect(binding: Binding): void {
    if (binding.seatId && (binding.role === "player" || binding.role === "host")) {
      const seat = this.state.players.find((p) => p.id === binding.seatId && !p.isBot);
      if (seat && (seat.disconnectedAt || seat.freeCards)) {
        this.commit(markReconnected(this.state, seat.id));
      }
    }
  }

  onDisconnect(binding: Binding): void {
    // Host disconnect is just a player disconnect now. The game, the
    // bots, and the timers keep running in the object.
    if (binding.seatId && (binding.role === "player" || binding.role === "host")) {
      this.commit(markDisconnected(this.state, binding.seatId));
    }
  }

  /** One composed timer pass, replacing the host's 250ms interval.
   *  Called from the object alarm and after intents that may have
   *  made a bot move due. */
  tick(): void {
    this.commit(
      tickFreeCardHolds(tickInactive(tickIdle(tickHolds(tickCountdown(this.state))))),
    );
    if (this.state.status === "playing" && this.state.players.some((p) => p.isBot)) {
      stepBots(this.state, this.botMemory, (mutator) => {
        this.commit(mutator(this.state));
      });
    }
  }

  /** Earliest time tick() could change anything, or null when the
   *  room can sleep until the next intent or connection event. The
   *  object sets a single alarm for this and hibernates. */
  nextDeadlineMs(now = Date.now()): number | null {
    const s = this.state;
    const deadlines: number[] = [];
    if (s.status === "countdown" && s.countdownEndsAt) deadlines.push(s.countdownEndsAt);
    if (s.status === "playing") {
      for (const slot of s.center) {
        if (slot.heldBy && slot.heldUntil) deadlines.push(slot.heldUntil);
      }
      for (const p of s.players) {
        for (const h of p.freePileHolds ?? []) {
          if (h?.heldUntil) deadlines.push(h.heldUntil);
        }
        if (!p.isBot && p.lastActiveAt && !p.disconnectedAt && !s.inactivityDisabled) {
          deadlines.push(p.lastActiveAt + 45_000);
        }
        if (p.disconnectedAt && !p.freeCards && !s.inactivityDisabled) {
          deadlines.push(p.disconnectedAt + 15_000);
        }
      }
      if (s.players.some((p) => p.isBot)) {
        // Bots act every 0.7-1.5s; wake at the earliest due bot,
        // capped so a stale memory cannot park the room.
        const due = [...this.botMemory.nextActionAt.values()];
        deadlines.push(due.length ? Math.min(...due) : now + 250);
      }
    }
    const future = deadlines.filter((d) => d > now);
    if (future.length) return Math.min(...future);
    return deadlines.length ? now : null;
  }
}
