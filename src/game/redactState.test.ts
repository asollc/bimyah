import { test } from "node:test";
import assert from "node:assert/strict";
import { redactStateForViewer } from "./redactState";
import {
  createInitialGame,
  declareBimyah,
  newTournament,
  nextMatch,
  resetToLobby,
} from "./engine";
import type { GameState } from "./types";

function fixture(): GameState {
  const state = createInitialGame(
    "1234",
    [
      { id: "alice", name: "Alice", isBot: false },
      { id: "bob", name: "Bob", isBot: false },
      { id: "carol", name: "Carol", isBot: false },
    ],
    { mode: "tournament", pointLimit: 100 },
  );
  state.status = "playing";
  const [alice, bob, carol] = state.players;
  alice.piles = [
    [{ id: "a-secret", rank: "K", suit: "♠" }],
    [
      { id: "a-locked-1", rank: "7", suit: "♠" },
      { id: "a-locked-2", rank: "7", suit: "♥" },
    ],
  ];
  alice.pileLocked = [false, true];
  alice.hand = [{ id: "a-hand", rank: "Q", suit: "♦" }];
  bob.piles = [[{ id: "b-secret", rank: "3", suit: "♣" }]];
  bob.pileLocked = [false];
  bob.hand = [{ id: "b-hand", rank: "9", suit: "♥" }];
  carol.freeCards = true;
  carol.piles = [[{ id: "c-free", rank: "5", suit: "♦" }]];
  carol.pileLocked = [false];
  return state;
}

test("viewer keeps own cards, others are hidden with counts preserved", () => {
  const view = redactStateForViewer(fixture(), "alice");
  const [alice, bob] = view.players;
  assert.equal(alice.hand[0].id, "a-hand");
  assert.equal(alice.piles[0][0].id, "a-secret");
  assert.equal(bob.hand.length, 1);
  assert.notEqual(bob.hand[0].id, "b-hand");
  assert.notEqual(bob.piles[0][0].id, "b-secret");
  assert.ok(bob.hand[0].id.startsWith("hidden:"));
});

test("locked piles and free-cards piles stay public", () => {
  const view = redactStateForViewer(fixture(), "bob");
  const [alice, , carol] = view.players;
  assert.equal(alice.piles[1][0].id, "a-locked-1");
  assert.notEqual(alice.piles[0][0].id, "a-secret");
  assert.equal(carol.piles[0][0].id, "c-free");
});

test("spectator sees no seat's hidden cards or reentry codes", () => {
  const state = fixture();
  const view = redactStateForViewer(state, null);
  const json = JSON.stringify(view);
  for (const secret of ["a-secret", "a-hand", "b-secret", "b-hand"]) {
    assert.ok(!json.includes(secret), secret);
  }
  for (const p of state.players) {
    if (p.reentryCode) assert.ok(!json.includes(`"reentryCode":"${p.reentryCode}"`));
  }
  // Input not mutated.
  assert.equal(state.players[0].hand[0].id, "a-hand");
});

test("reclaim ack only reaches the reclaimed seat", () => {
  const state = fixture() as GameState & { reclaimAck?: unknown };
  state.reclaimAck = { requestId: "r1", playerId: "bob", name: "Bob", seat: 2, at: 1 };
  const forAlice = redactStateForViewer(state, "alice") as typeof state;
  const forBob = redactStateForViewer(state, "bob") as typeof state;
  assert.equal(forAlice.reclaimAck, undefined);
  assert.ok(forBob.reclaimAck);
});

// Engine guards shipped with the same audit batch (M2/M3).
test("declareBimyah is one-shot and resets require won status", () => {
  const state = fixture();
  const alice = state.players[0];
  alice.pileLocked = [true, true];
  const won = declareBimyah(state, "alice");
  assert.equal(won.status, "won");
  assert.equal(won.matchHistory.length, 1);
  const replayed = declareBimyah(won, "alice");
  assert.equal(replayed, won);
  assert.equal(resetToLobby(state), state);
  assert.equal(nextMatch(state), state);
  assert.equal(newTournament(state, 50), state);
  assert.equal(newTournament(won, 0), won);
  assert.equal(newTournament(won, 1001), won);
  assert.equal(newTournament(won, 50).status, "lobby");
  assert.equal(resetToLobby(won).status, "lobby");
});
