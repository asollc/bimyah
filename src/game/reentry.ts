/**
 * Per-device storage for personal reentry codes.
 * Each player keeps their own 4-digit code per gameId so they can rejoin
 * the same seat after a disconnect / refresh / network change.
 *
 * Records expire after 24 hours and carry the room instance id when
 * known (audit 2026-12-25 #81/#179): a code saved for a dead room must
 * not auto-reclaim a seat in a later room that reuses the same 4-digit
 * room code, and a later user of a shared browser must not inherit
 * reclaim credentials indefinitely. Legacy records (bare code / no
 * timestamp) are accepted once and restamped, so an in-flight game
 * survives the upgrade but the credential gains an expiry.
 */

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function key(gameId: string) {
  return `bimyah_reentry_${gameId}`;
}

function fresh(updatedAt: unknown): boolean {
  return (
    typeof updatedAt === "number" &&
    Number.isFinite(updatedAt) &&
    Date.now() - updatedAt < MAX_AGE_MS &&
    updatedAt <= Date.now()
  );
}

const LAST_ROOM_KEY = "bimyah_last_room";

export function saveLastRoom(gameId: string): void {
  try {
    localStorage.setItem(
      LAST_ROOM_KEY,
      JSON.stringify({ gameId, updatedAt: Date.now() }),
    );
  } catch {
    // ignore
  }
}

export function loadLastRoom(): string | null {
  try {
    const raw = localStorage.getItem(LAST_ROOM_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as {
        gameId?: unknown;
        updatedAt?: unknown;
      } | null;
      if (parsed && typeof parsed.gameId === "string") {
        if (!fresh(parsed.updatedAt)) {
          localStorage.removeItem(LAST_ROOM_KEY);
          return null;
        }
        return parsed.gameId;
      }
    } catch {
      /* legacy bare room code below */
    }
    if (/^\d{4}$/.test(raw)) {
      saveLastRoom(raw);
      return raw;
    }
    localStorage.removeItem(LAST_ROOM_KEY);
    return null;
  } catch {
    return null;
  }
}

export function clearLastRoom(): void {
  try {
    localStorage.removeItem(LAST_ROOM_KEY);
  } catch {
    // ignore
  }
}

export type ReentryRecord = {
  code: string;
  /** Room instance the code was issued in, when known. */
  instanceId: string | null;
};

export function saveReentryCode(
  gameId: string,
  code: string,
  instanceId?: string | null,
): void {
  try {
    const prior = instanceId === undefined ? loadReentryRecord(gameId) : null;
    localStorage.setItem(
      key(gameId),
      JSON.stringify({
        code,
        instanceId: instanceId ?? prior?.instanceId ?? null,
        updatedAt: Date.now(),
      }),
    );
  } catch {
    // ignore
  }
}

export function loadReentryRecord(gameId: string): ReentryRecord | null {
  try {
    const raw = localStorage.getItem(key(gameId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as {
        code?: unknown;
        instanceId?: unknown;
        updatedAt?: unknown;
      } | null;
      if (parsed && typeof parsed.code === "string") {
        if (!fresh(parsed.updatedAt) || !/^\d{4}$/.test(parsed.code)) {
          localStorage.removeItem(key(gameId));
          return null;
        }
        return {
          code: parsed.code,
          instanceId:
            typeof parsed.instanceId === "string" ? parsed.instanceId : null,
        };
      }
    } catch {
      /* legacy bare code below */
    }
    if (/^\d{4}$/.test(raw)) {
      saveReentryCode(gameId, raw, null);
      return { code: raw, instanceId: null };
    }
    localStorage.removeItem(key(gameId));
    return null;
  } catch {
    return null;
  }
}

export function loadReentryCode(gameId: string): string | null {
  return loadReentryRecord(gameId)?.code ?? null;
}

export function clearReentryCode(gameId: string): void {
  try {
    localStorage.removeItem(key(gameId));
  } catch {
    // ignore
  }
}

/**
 * Seat claims (Ronya, 2026-10-27): when a player enters a lobby they are
 * assigned an invisible seat number. The device remembers which seat (and
 * player id) it holds in each room, so rejoining a started game is a
 * one-tap reclaim of exactly that seat, and only devices holding a seat
 * claim for the room can get back in as players.
 */
export type SeatClaim = { seat: number; playerId: string };

function seatKey(gameId: string) {
  return `bimyah_seat_${gameId}`;
}

export function saveSeatClaim(gameId: string, claim: SeatClaim): void {
  try {
    localStorage.setItem(
      seatKey(gameId),
      JSON.stringify({ ...claim, updatedAt: Date.now() }),
    );
  } catch {
    // ignore
  }
}

export function loadSeatClaim(gameId: string): SeatClaim | null {
  try {
    const raw = localStorage.getItem(seatKey(gameId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SeatClaim> & {
      updatedAt?: unknown;
    };
    if (typeof parsed.seat !== "number" || typeof parsed.playerId !== "string") {
      localStorage.removeItem(seatKey(gameId));
      return null;
    }
    if (parsed.updatedAt === undefined) {
      // Legacy claim: restamp so it gains the 24h bound.
      saveSeatClaim(gameId, { seat: parsed.seat, playerId: parsed.playerId });
    } else if (!fresh(parsed.updatedAt)) {
      localStorage.removeItem(seatKey(gameId));
      return null;
    }
    return { seat: parsed.seat, playerId: parsed.playerId };
  } catch {
    return null;
  }
}

export function clearSeatClaim(gameId: string): void {
  try {
    localStorage.removeItem(seatKey(gameId));
  } catch {
    // ignore
  }
}
