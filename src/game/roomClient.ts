// Room identity for private Realtime channels (hidden-cards fix,
// Ronya decision 2026-12-12, Option A).
//
// Every room participant needs an auth.uid() so realtime.messages RLS
// can authorize per-seat topics. Signed-in players and guests alike
// use a dedicated anonymous session on a separate Supabase client:
// the anonymous session never pollutes the app auth state (a guest
// must not suddenly look signed in), and a real account session is
// never copied between clients (refresh-token rotation would fight).
// The seat's accountId still rides in the player record for cosmetics
// and match-result records; the anonymous uid is only the transport
// identity that membership binds to a seat. Anonymous users are
// deleted server-side after 7 days (pg_cron), so a stale stored
// session is replaced transparently below.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  authStorage,
  isFramed,
  noopLock,
  supabaseEnv,
} from "@/integrations/supabase/client";

let _client: SupabaseClient | undefined;

export function roomClient(): SupabaseClient {
  if (!_client) {
    const { url, key } = supabaseEnv();
    _client = createClient(url, key, {
      auth: {
        persistSession: true,
        detectSessionInUrl: false,
        autoRefreshToken: true,
        storage: authStorage,
        storageKey: "bimyah-room-auth",
        ...(isFramed() ? { lock: noopLock } : {}),
      },
    });
    _client.auth.onAuthStateChange((_event, session) => {
      if (session) void _client?.realtime.setAuth(session.access_token);
    });
  }
  return _client;
}

const ROOM_SESSION_STAMP_KEY = "bimyah-room-auth-stamp";
const ROOM_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Drop the anonymous room identity entirely (2026-12-18 audit #153).
 *  Account sign-out must call this so the next user of a shared
 *  browser does not inherit the previous player's room uid and its
 *  private seat-topic rights. AuthProvider sign-out / identity
 *  change must call this with clearRehost (audit 2026-12-25 #22);
 *  ensureRoomSession also rotates sessions older than 24 hours as
 *  an interim bound. */
export async function clearRoomSession(
  opts: { clearRehost?: boolean } = {},
): Promise<void> {
  if (opts.clearRehost) clearAllRehostTokens();
  try {
    await roomClient().auth.signOut();
  } catch {
    /* still clear the stored copy below */
  }
  try {
    authStorage.removeItem("bimyah-room-auth");
    authStorage.removeItem(ROOM_SESSION_STAMP_KEY);
  } catch {
    /* ignore */
  }
}

/** Ensure an anonymous room session exists and the realtime socket
 *  carries its token (private channels authorize per subscription). */
export async function ensureRoomSession(): Promise<string> {
  const client = roomClient();
  const { data } = await client.auth.getSession();
  let session = data.session;
  if (session) {
    // Interim shared-device bound (#153): a stored room identity
    // older than 24 hours is rotated instead of inherited forever.
    let stamp = 0;
    try {
      stamp = Number(authStorage.getItem(ROOM_SESSION_STAMP_KEY)) || 0;
    } catch {
      stamp = 0;
    }
    if (!stamp) {
      // First run with stamping: start the clock now rather than
      // rotating a possibly live membership mid-rejoin.
      try {
        authStorage.setItem(ROOM_SESSION_STAMP_KEY, String(Date.now()));
      } catch {
        /* ignore */
      }
    } else if (Date.now() - stamp > ROOM_SESSION_MAX_AGE_MS) {
      await clearRoomSession();
      session = null;
    }
  }
  if (session) {
    // A stored session whose anonymous user was cleaned up (7-day
    // rule) or revoked must not wedge room joins: verify it once.
    const { data: userData, error } = await client.auth.getUser();
    if (error || !userData.user) {
      await client.auth.signOut().catch(() => {});
      session = null;
    }
  }
  if (!session) {
    const { data: anon, error } = await client.auth.signInAnonymously();
    if (error || !anon.session) {
      throw new Error(
        "Could not connect to the game server. Check your connection and try again.",
      );
    }
    session = anon.session;
    try {
      authStorage.setItem(ROOM_SESSION_STAMP_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
  }
  await client.realtime.setAuth(session.access_token);
  return session.user.id;
}

/** Random per-session member token. Intents carry it; only its hash
 *  is stored server-side. Broadcast does not expose the sender to the
 *  host, so this token is how the host binds an intent to the seat
 *  its sender owns. Only the host subscribes to the intents topic,
 *  so tokens are never visible to other members. */
export function newMemberToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Rehost token (audit decision 14, 2026-12-24): issued to the host
 *  at room creation so a host who reconnects in a new anonymous
 *  session can resume their own room instead of waiting for expiry.
 *  The raw token lives only in this browser's localStorage, keyed by
 *  room code; the server stores only its SHA-256 hash, bound to the
 *  room and host seat, expiring with the room, and rotates it on
 *  every successful host entry. Records expire after 24 hours, the
 *  room lifetime cap. */
const REHOST_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function rehostTokenKey(code: string): string {
  return `bimyah_rehost_${code}`;
}

export function saveRehostToken(code: string, token: string): void {
  try {
    localStorage.setItem(
      rehostTokenKey(code),
      JSON.stringify({ token, updatedAt: Date.now() }),
    );
  } catch {
    /* private mode: rehost falls back to waiting for expiry */
  }
}

export function loadRehostToken(code: string): string | null {
  try {
    const raw = localStorage.getItem(rehostTokenKey(code));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      token?: unknown;
      updatedAt?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed.token !== "string" ||
      parsed.token.length < 16 ||
      parsed.token.length > 128 ||
      typeof parsed.updatedAt !== "number" ||
      Date.now() - parsed.updatedAt > REHOST_TOKEN_MAX_AGE_MS
    ) {
      localStorage.removeItem(rehostTokenKey(code));
      return null;
    }
    return parsed.token;
  } catch {
    return null;
  }
}

export function clearRehostToken(code: string): void {
  try {
    localStorage.removeItem(rehostTokenKey(code));
  } catch {
    /* ignore */
  }
}

/** Remove every stored rehost token (#22): sign-out must not leave a
 *  token the next browser user can resume hosting with. */
export function clearAllRehostTokens(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("bimyah_rehost_")) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

export async function memberTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export type RoomRpcResult = {
  ok: boolean;
  reason?: string;
  role?: string;
  seat_id?: string | null;
  account_id?: string | null;
  instance_id?: string | null;
  /** host_seat_accounts: seat id -> verified account id. */
  seats?: Record<string, string | null> | null;
};

export async function roomRpc(
  fn: string,
  args: Record<string, unknown>,
): Promise<RoomRpcResult> {
  const { data, error } = await roomClient().rpc(fn, args);
  if (error) throw new Error(error.message);
  return (data ?? { ok: false }) as RoomRpcResult;
}
