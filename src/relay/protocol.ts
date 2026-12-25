// Relay wire protocol. See ~/workspace/bimyah-relay-work/SPEC.md section 5.
//
// One WebSocket per client to /api/relay/room/<code>. The Worker
// authenticates the upgrade (Supabase account JWT when signed in, plus
// the anonymous room session and member token the current transport
// already uses) and forwards to the room Durable Object with a
// server-derived binding. Payload actor ids are never trusted.

import type { ChatMessage, GameState } from "../game/types";
import type { Intent } from "../game/intents";

/** Server-derived identity for one connection. Set at join, stored in
 *  the WebSocket attachment so it survives hibernation. */
export type Binding = {
  /** game_room_members auth_uid (anonymous room session) or Discord seat token hash id. */
  memberId: string;
  role: "host" | "player" | "pending" | "spectator";
  /** Seat this connection owns, null while pending. */
  seatId: string | null;
  /** Bimyah account id from the verified account JWT, null for guests.
   *  This is the ONLY source of accountId in relay rooms. */
  accountId: string | null;
  transport: "web" | "discord-poll" | "yapin-poll";
};

export type ClientMessage =
  | { t: "intent"; intent: Intent; clientSeq: number }
  | { t: "chat"; channel: "match" | "spectator"; text: string; clientSeq: number }
  | { t: "hello"; lastStateSeq: number; lastChatSeq: number }
  | { t: "ping" };

export type ServerMessage =
  // Full redacted snapshot for this viewer. state.chat is ALWAYS absent.
  | { t: "state"; seq: number; state: GameState; you: { seatId: string | null; role: Binding["role"] } }
  // Chat is its own stream, sequenced separately from state.
  | { t: "chat"; seq: number; message: ChatMessage }
  | { t: "chatHistory"; messages: Array<{ seq: number; message: ChatMessage }> }
  | { t: "ack"; clientSeq: number; stateSeq: number }
  | { t: "reject"; clientSeq: number; reason: string }
  | { t: "pong"; serverNow: number }
  | { t: "roomClosed"; reason: string };
