import type { GameState } from "./types";

/**
 * localStorage-based persistence so a player can:
 *  - close and reopen the tab
 *  - background the app on mobile (and have iOS/Android kill the page)
 *  - lose network briefly
 * ...and still rejoin the same game with the same identity, restoring
 * the last-known authoritative state immediately while the WebRTC
 * connection re-establishes in the background.
 *
 * Records expire after 24 hours and persisted state never carries
 * reentry codes (2026-12-18 audit #74): a later user of the same
 * browser profile must not inherit seat credentials or hidden-card
 * state indefinitely. Legacy records without a timestamp are treated
 * as expired.
 */

type StoredIdentity = {
  meId: string;
  name: string;
  role: "host" | "joiner" | "spectator";
  updatedAt: number;
};

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function stateKey(gameId: string) {
  return `bimyah_state_${gameId}`;
}
function identityKey(gameId: string) {
  return `bimyah_identity_${gameId}`;
}

function fresh(updatedAt: unknown): boolean {
  return (
    typeof updatedAt === "number" &&
    Number.isFinite(updatedAt) &&
    Date.now() - updatedAt < MAX_AGE_MS &&
    updatedAt <= Date.now()
  );
}

export function saveState(gameId: string, state: GameState): void {
  try {
    // Strip every seat's reentry code and any reclaim ack before the
    // state touches disk; the host's in-memory copy stays authoritative.
    const { reclaimAck: _ack, ...rest } = state as GameState & {
      reclaimAck?: unknown;
    };
    const safe: GameState = {
      ...rest,
      players: state.players.map((p) =>
        p.reentryCode ? { ...p, reentryCode: undefined } : p,
      ),
    };
    localStorage.setItem(
      stateKey(gameId),
      JSON.stringify({ updatedAt: Date.now(), state: safe }),
    );
  } catch {
    // quota / private mode — ignore
  }
}

export function loadState(gameId: string): GameState | null {
  try {
    const raw = localStorage.getItem(stateKey(gameId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      updatedAt?: unknown;
      state?: GameState;
    } | null;
    if (!parsed || typeof parsed !== "object" || !fresh(parsed.updatedAt) || !parsed.state) {
      localStorage.removeItem(stateKey(gameId));
      return null;
    }
    return parsed.state;
  } catch {
    return null;
  }
}

export function saveIdentity(gameId: string, identity: Omit<StoredIdentity, "updatedAt">): void {
  try {
    const payload: StoredIdentity = { ...identity, updatedAt: Date.now() };
    localStorage.setItem(identityKey(gameId), JSON.stringify(payload));
    // Mirror to sessionStorage for any legacy reads.
    sessionStorage.setItem(`bimyah_me_${gameId}`, identity.meId);
    sessionStorage.setItem(`bimyah_name_${gameId}`, identity.name);
  } catch {
    // ignore
  }
}

export function loadIdentity(gameId: string): StoredIdentity | null {
  try {
    const raw = localStorage.getItem(identityKey(gameId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredIdentity> | null;
    if (
      !parsed ||
      typeof parsed.meId !== "string" ||
      typeof parsed.name !== "string" ||
      !fresh(parsed.updatedAt)
    ) {
      localStorage.removeItem(identityKey(gameId));
      return null;
    }
    return parsed as StoredIdentity;
  } catch {
    return null;
  }
}

export function clearGame(gameId: string): void {
  try {
    localStorage.removeItem(stateKey(gameId));
    localStorage.removeItem(identityKey(gameId));
    sessionStorage.removeItem(`bimyah_me_${gameId}`);
    sessionStorage.removeItem(`bimyah_name_${gameId}`);
  } catch {
    // ignore
  }
}
