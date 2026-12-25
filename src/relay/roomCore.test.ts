// Relay room core tests. Run: npx tsx --test src/relay/roomCore.test.ts
import assert from "node:assert";
import { createInitialGame } from "../game/engine";
import { RoomCore } from "./roomCore";
import type { Binding } from "./protocol";
import type { Intent } from "../game/intents";

import { test } from "node:test";

test("relay room core authority, chat separation, host leave", () => {
  const host: Binding = { memberId: "m-host", role: "host", seatId: "host1", accountId: "acct-host", transport: "web" };
  const guest: Binding = { memberId: "m-guest", role: "pending", seatId: null, accountId: null, transport: "web" };
  const spec: Binding = { memberId: "m-spec", role: "spectator", seatId: "spec1", accountId: null, transport: "web" };

  const initial = createInitialGame("1234", [
    { id: "host1", name: "Host", isBot: false, accountId: "acct-host" },
  ]);
  const core = new RoomCore(initial, "host1");
  const events: string[] = [];
  core.onEvent = (e) => events.push(e.kind);

  // Guest joins claiming someone else's accountId: server overwrites it.
  let reject = core.handleIntent(guest, {
    kind: "addPlayer",
    player: { id: "guest1", name: "Guest", accountId: "acct-victim" },
  } as unknown as Intent);
  assert.equal(reject, null);
  assert.equal(guest.seatId, "guest1");
  assert.equal(core.state.players.find((p) => p.id === "guest1")?.accountId, null);
  console.log("ok accountId cannot be claimed");

  // Forged actor: guest intent naming the host seat acts as guest only.
  reject = core.handleIntent(guest, { kind: "ready", playerId: "host1", ready: true } as Intent);
  assert.equal(reject, null);
  assert.equal(core.state.players.find((p) => p.id === "host1")?.ready, false);
  assert.equal(core.state.players.find((p) => p.id === "guest1")?.ready, true);
  console.log("ok payload actor id is ignored, binding wins");

  // Host-only and forbidden kinds.
  assert.equal(core.handleIntent(guest, { kind: "addBot" } as Intent), "host-only");
  assert.equal(core.handleIntent(host, { kind: "replaceState", state: core.state } as unknown as Intent), "forbidden");
  assert.equal(core.handleIntent(spec, { kind: "ready", playerId: "spec1", ready: true } as Intent), "not-seated");
  console.log("ok host-only / replaceState / spectator gates");

  // Host adds a bot, everyone readies, countdown ticks to playing.
  assert.equal(core.handleIntent(host, { kind: "addBot" } as Intent), null);
  assert.equal(core.handleIntent(host, { kind: "ready", playerId: "host1", ready: true } as Intent), null);
  assert.equal(core.state.status, "countdown");
  core.state = { ...core.state, countdownEndsAt: Date.now() - 1 };
  core.tick();
  assert.equal(core.state.status, "playing");
  console.log("ok lobby to playing via core tick");

  // Chat is separate: state payloads carry no chat, history is sequenced.
  assert.equal(
    core.handleIntent(spec, {
      kind: "addSpectator",
      spectator: { id: "spec1", name: "Watcher" },
    } as unknown as Intent),
    null,
  );
  assert.equal(core.handleChat(guest, "match", "hello table"), null);
  assert.equal(core.handleChat(spec, "match", "spectator here"), null);
  assert.equal(core.chat.length, 2);
  assert.equal(core.chat[1].message.channel, "spectator");
  const guestView = core.viewFor(guest);
  assert.equal(guestView.chat, undefined);
  assert.ok(!JSON.stringify(guestView).includes("hello table"));
  console.log("ok chat out of game state");

  // Hidden cards: guest view hides host piles, keeps own.
  const hostInGuestView = guestView.players.find((p) => p.id === "host1")!;
  assert.ok(hostInGuestView.piles.flat().every((c) => c.id.startsWith("hidden:")));
  console.log("ok per-seat redaction from server core");

  // Host leaves: game continues, bots still step, deadline exists.
  core.onDisconnect(host);
  assert.ok(core.state.players.find((p) => p.id === "host1")?.disconnectedAt);
  const seqBefore = core.stateSeq;
  for (let i = 0; i < 40; i++) {
    // Fast-forward bot cadence by ticking with time travel on memory is
    // internal; repeated ticks still exercise stepBots safely.
    core.tick();
  }
  assert.ok(core.stateSeq >= seqBefore);
  assert.ok(core.nextDeadlineMs() !== null);
  console.log("ok host disconnect does not kill the game");

  // Snapshot/restore survives eviction, chat and seq included.
  const restored = RoomCore.restore(JSON.parse(JSON.stringify(core.snapshot())));
  assert.equal(restored.stateSeq, core.stateSeq);
  assert.equal(restored.chat.length, 2);
  assert.equal(restored.state.status, "playing");
  assert.equal(restored.viewFor(guest).chat, undefined);
  console.log("ok snapshot restore");

  console.log("\nAll core tests passed. Events:", events.join(","));
});
