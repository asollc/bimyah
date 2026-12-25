import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyIntent,
  applyRemoteIntent,
  gateRemoteIntent,
  isPlausibleGameState,
  reclaimAckOf,
  type Intent,
} from "./realtime";
import { createInitialGame } from "./engine";
import type { GameState, Player } from "./types";

// 2026-12-18 audit batch B-game-realtime regression tests. Each test
// uses a unique room id so module-level rate/reclaim budgets do not
// leak between tests.

let roomSeq = 0;
function fixture(): GameState {
  roomSeq++;
  const state = createInitialGame(
    `room-${roomSeq}`,
    [
      { id: "host1", name: "Host", isBot: false },
      { id: "alice", name: "Alice", isBot: false },
      { id: "bob", name: "Bob", isBot: false },
    ],
    { mode: "standard" },
  );
  state.hostId = "host1";
  state.players[0].reentryCode = "1111";
  state.players[1].reentryCode = "2222";
  state.players[2].reentryCode = "3333";
  return state;
}

function newPlayer(id: string, reentryCode: string): Player {
  return {
    id,
    name: "New",
    color: "red",
    isBot: false,
    ready: false,
    reentryCode,
    piles: [],
    pileLocked: [],
    hand: [],
    openPileIndex: null,
  } as Player;
}

test("#78 duplicate reentry code is rejected, unique code seats", () => {
  const state = fixture();
  const dup = applyIntent(state, {
    kind: "addPlayer",
    player: newPlayer("mallory", "2222"),
  });
  assert.equal(dup.players.some((p) => p.id === "mallory"), false);
  const ok = applyIntent(state, {
    kind: "addPlayer",
    player: newPlayer("carol", "4444"),
  });
  assert.equal(ok.players.some((p) => p.id === "carol"), true);
});

test("#46 remote addPlayer cannot claim the host id", () => {
  const state = fixture();
  state.players = state.players.filter((p) => p.id !== "host1");
  const intent: Intent = { kind: "addPlayer", player: newPlayer("host1", "9999") };
  assert.equal(gateRemoteIntent(state, intent), false);
  const next = applyRemoteIntent(state, intent);
  assert.equal(next.players.some((p) => p.id === "host1"), false);
});

test("#4/#47 spectator id colliding with a seat (incl. bot) is rejected", () => {
  const state = fixture();
  state.players.push({ ...newPlayer("bot_1", "0000"), isBot: true });
  for (const id of ["host1", "alice", "bot_1"]) {
    const intent: Intent = {
      kind: "addSpectator",
      spectator: { id, name: "Mallory" },
    };
    assert.equal(gateRemoteIntent(state, intent), false, id);
    const next = applyIntent(state, intent);
    assert.equal((next.spectators ?? []).some((s) => s.id === id), false, id);
  }
  const ok = applyIntent(state, {
    kind: "addSpectator",
    spectator: { id: "watcher1", name: "Watcher" },
  });
  assert.equal((ok.spectators ?? []).some((s) => s.id === "watcher1"), true);
});

test("#6 success does not erase the reclaim failure budget", () => {
  const state = fixture();
  let s = state;
  for (let i = 0; i < 4; i++) {
    s = applyRemoteIntent(s, {
      kind: "reclaimSeat",
      code: "0000",
      requestId: `rq_fail${i}`,
    });
  }
  // Attacker's own known code succeeds...
  s = applyRemoteIntent(s, {
    kind: "reclaimSeat",
    code: "2222",
    playerId: "alice",
    requestId: "rq_own1",
  });
  assert.equal(reclaimAckOf(s)?.playerId, "alice");
  // ...but the 4 failures still count: one more failure locks reclaim,
  // and even a correct code is then refused.
  s = applyRemoteIntent(s, {
    kind: "reclaimSeat",
    code: "0000",
    requestId: "rq_fail9",
  });
  const locked = applyRemoteIntent(s, {
    kind: "reclaimSeat",
    code: "3333",
    playerId: "bob",
    requestId: "rq_bob1",
  });
  assert.notEqual(reclaimAckOf(locked)?.requestId, "rq_bob1");
});

test("#78 hinted reclaim never falls through to another seat", () => {
  const state = fixture();
  // Alice's code with Bob's hint must not reclaim Alice.
  const next = applyRemoteIntent(state, {
    kind: "reclaimSeat",
    code: "2222",
    playerId: "bob",
    requestId: "rq_hint1",
  });
  assert.equal(reclaimAckOf(next), null);
});

test("#18 connected seat reclaim is refused without burning budget", () => {
  const state = fixture();
  const opts = { seatConnected: (id: string) => id === "alice" };
  for (let i = 0; i < 6; i++) {
    const refused = applyRemoteIntent(
      state,
      { kind: "reclaimSeat", code: "2222", playerId: "alice", requestId: `rq_c${i}` },
      opts,
    );
    assert.equal(reclaimAckOf(refused), null);
  }
  // Budget untouched: once disconnected, the correct code works.
  const ok = applyRemoteIntent(
    state,
    { kind: "reclaimSeat", code: "2222", playerId: "alice", requestId: "rq_c9" },
    { seatConnected: () => false },
  );
  assert.equal(reclaimAckOf(ok)?.playerId, "alice");
});

test("#21 reclaim rotation spends the old code", () => {
  const state = fixture();
  const next = applyRemoteIntent(
    state,
    { kind: "reclaimSeat", code: "2222", playerId: "alice", requestId: "rq_rot1" },
    { rotateReentry: true },
  );
  assert.equal(reclaimAckOf(next)?.playerId, "alice");
  const alice = next.players.find((p) => p.id === "alice");
  assert.match(alice?.reentryCode ?? "", /^\d{4}$/);
  assert.notEqual(alice?.reentryCode, "2222");
  const replay = applyRemoteIntent(next, {
    kind: "reclaimSeat",
    code: "2222",
    playerId: "alice",
    requestId: "rq_rot2",
  });
  assert.notEqual(reclaimAckOf(replay)?.requestId, "rq_rot2");
});

test("#152 cosmetic URLs outside issued origins are dropped", () => {
  const state = fixture();
  const player = newPlayer("carol", "4444");
  player.avatarUrl = "https://evil.example/track.png";
  player.cardBackUrl = "https://xetlumsehzltnbucexdk.supabase.co/storage/v1/object/public/x.png";
  const next = applyIntent(state, { kind: "addPlayer", player });
  const carol = next.players.find((p) => p.id === "carol");
  assert.equal(carol?.avatarUrl, null);
  assert.match(carol?.cardBackUrl ?? "", /supabase\.co/);
});

test("#76/#151 plausible-state check bounds size and strings", () => {
  const state = fixture();
  assert.equal(isPlausibleGameState(state, state.id), true);
  const hugeName = structuredClone(state);
  hugeName.players[0].name = "x".repeat(5000);
  assert.equal(isPlausibleGameState(hugeName, state.id), false);
  const hugeChat = structuredClone(state);
  hugeChat.chat = [
    {
      id: "m1",
      channel: "match",
      authorId: "alice",
      authorName: "Alice",
      avatarUrl: null,
      color: null,
      isSpectator: false,
      text: "x".repeat(100_000),
      ts: 1,
    },
  ];
  assert.equal(isPlausibleGameState(hugeChat, state.id), false);
  assert.equal(isPlausibleGameState({ id: state.id, status: "lobby" }, state.id), false);
  assert.equal(isPlausibleGameState(state, "other-room"), false);
});

// ===== 2026-12-25 audit, game group =====
import {
  matchResultSeats,
  remoteIntentRateOk,
} from "./realtime";
import { holdFreeCard, swapFreeCard } from "./engine";

test("2026-12-25 #16 free-card hold/swap cannot touch a locked pile", () => {
  const state = fixture();
  state.status = "playing";
  const [host, alice, bob] = state.players;
  host.openPileIndex = 0;
  host.hand = [{ id: "h1", rank: "2", suit: "♠" }];
  bob.freeCards = true;
  bob.piles = [[{ id: "locked1", rank: "7", suit: "♠" }], [{ id: "free1", rank: "9", suit: "♥" }]];
  bob.pileLocked = [true, false];
  const held = holdFreeCard(state, "host1", "bob", 0, "locked1");
  assert.equal(held, state);
  const okHold = holdFreeCard(state, "host1", "bob", 1, "free1");
  assert.notEqual(okHold, state);
  // Pile locks between hold and swap: swap refuses.
  const lockedNow = structuredClone(okHold);
  lockedNow.players[2].pileLocked = [true, true];
  assert.equal(swapFreeCard(lockedNow, "host1", "h1"), lockedNow);
  // Owner reconnects between hold and swap: swap refuses.
  const backNow = structuredClone(okHold);
  backNow.players[2].freeCards = false;
  assert.equal(swapFreeCard(backNow, "host1", "h1"), backNow);
  void alice;
});

test("2026-12-25 #20 remote addPlayer cannot claim an empty roster seat", () => {
  const state = fixture();
  state.mode = "tournament";
  state.matchNumber = 2;
  state.matchHistory = [{} as never];
  state.tournamentRoster = [
    { seat: 1, playerId: "host1", name: "Host" },
    { seat: 4, playerId: "dropped1", name: "Dropped" },
  ];
  const intent: Intent = { kind: "addPlayer", player: newPlayer("dropped1", "9999") };
  assert.equal(gateRemoteIntent(state, intent), false);
  const next = applyRemoteIntent(state, intent, { senderKey: "attacker" });
  assert.equal(next.players.some((p) => p.id === "dropped1"), false);
});

test("2026-12-25 #21 addPlayer flood naming a victim keys on the sender", () => {
  const room = `room-flood-${Date.now()}`;
  const flood: Intent = { kind: "addPlayer", player: newPlayer("victim", "9999") };
  let allowed = 0;
  for (let i = 0; i < 200; i++) {
    if (remoteIntentRateOk(room, flood, Date.now(), "attacker-hash")) allowed++;
  }
  assert.ok(allowed < 200, "sender bucket caps the flood");
  // The victim's own bucket is untouched.
  const victimIntent: Intent = { kind: "ready", playerId: "victim", ready: true };
  assert.equal(remoteIntentRateOk(room, victimIntent), true);
});

test("2026-12-25 #82 bidi/format characters are stripped from names", () => {
  const state = fixture();
  const player = newPlayer("carol", "4444");
  player.name = "Al\u2066ice\u061c\u3164";
  const next = applyIntent(state, { kind: "addPlayer", player });
  assert.equal(next.players.find((p) => p.id === "carol")?.name, "Alice");
});

test("2026-12-25 #151 cosmetic URLs pin to issued hosts", () => {
  const state = fixture();
  const player = newPlayer("carol", "4444");
  player.avatarUrl = "https://cdn.discordapp.com/attachments/1/2/track.png";
  player.cardBackUrl = "https://raw.githubusercontent.com/evil/track.png";
  player.titleUrl = "https://playbimyah.com:8443/track.png";
  const next = applyIntent(state, { kind: "addPlayer", player });
  const carol = next.players.find((p) => p.id === "carol");
  assert.equal(carol?.avatarUrl, null);
  assert.equal(carol?.cardBackUrl, null);
  assert.equal(carol?.titleUrl, null);
});

test("2026-12-25 #19 match results use verified accounts only", () => {
  const state = fixture();
  state.players[1].accountId = "victim-account";
  const seats = matchResultSeats(state, undefined, { alice: null, host1: "host-acct" });
  assert.equal(seats.find((x) => x.seat_id === "alice")?.account_id, null);
  assert.equal(seats.find((x) => x.seat_id === "host1")?.account_id, "host-acct");
});
