import type { Card, GameState, Player } from "./types";

/**
 * Per-recipient state redaction (hidden-card spike, 2026-12-12 audit).
 *
 * Today the host broadcasts the full authoritative GameState to every
 * client on a public channel, so any participant (or code guesser) can
 * read every player's face-down piles and hand from the payload even
 * though the UI does not show them. This helper builds the copy a
 * single viewer is entitled to see. It is preparatory only: nothing in
 * live play calls it yet, because delivering a different copy per
 * recipient needs private channels or a server relay (see
 * ~/workspace/security-audits/2026-12-12/bimyah/hidden-cards-design.md).
 *
 * Wired into live play 2026-12-12: the host publishes this copy per
 * seat on private topics, and the Discord polling API returns it per
 * seat token (see realtime.ts / routes/api/discord/game.ts).
 *
 * What stays visible to everyone, matching current UI rules:
 * - Pile and hand sizes (counts), pileLocked flags, openPileIndex.
 * - Locked piles: a declared set is public and scores points.
 * - A free-cards player's piles: public by design, other players hold
 *   and swap real card ids from them.
 * - Center slots, scores, chat, spectators, tournament fields.
 * What is hidden from everyone but the owner:
 * - Cards in unlocked piles and in hand (rank, suit and real card id).
 * - Every seat's reentryCode (already stripped on broadcast today).
 * - A reclaim ack addressed to a different seat.
 */

function hiddenCard(ownerId: string, where: string, index: number): Card {
  // Rank/suit are placeholders, not the real card. The id is synthetic
  // and stable for a given slot so list rendering keys do not churn,
  // and it can never collide with a real deck id used in intents.
  return { id: `hidden:${ownerId}:${where}:${index}`, rank: "A", suit: "♠" };
}

function redactPlayer(player: Player, viewerId: string | null): Player {
  const isViewer = viewerId !== null && player.id === viewerId;
  if (isViewer) {
    return player.reentryCode ? { ...player, reentryCode: undefined } : player;
  }
  const pilesPublic = player.freeCards === true;
  return {
    ...player,
    reentryCode: undefined,
    piles: player.piles.map((pile, pileIndex) =>
      pilesPublic || player.pileLocked[pileIndex]
        ? pile
        : pile.map((_, i) => hiddenCard(player.id, `pile${pileIndex}`, i)),
    ),
    hand: player.hand.map((_, i) => hiddenCard(player.id, "hand", i)),
    // Free-card hold entries name the held card id; for a non-free
    // player there should be none, but never leak one if present.
    freePileHolds: pilesPublic ? player.freePileHolds : undefined,
  };
}

/**
 * Build the state copy `viewerId` may receive. Pass null for a
 * spectator or an unauthenticated probe: every seat is redacted
 * except its public parts. The input state is not mutated.
 */
export function redactStateForViewer(
  state: GameState,
  viewerId: string | null,
): GameState {
  const copy: GameState = {
    ...state,
    players: state.players.map((p) => redactPlayer(p, viewerId)),
  };
  // reclaimAck rides as an extra field on broadcast state (realtime.ts).
  // It names the reclaimed seat, so only that seat's copy keeps it.
  const ack = (state as GameState & { reclaimAck?: { playerId?: unknown } })
    .reclaimAck;
  if (ack && ack.playerId !== viewerId) {
    delete (copy as GameState & { reclaimAck?: unknown }).reclaimAck;
  }
  return copy;
}
