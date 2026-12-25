// Supabase client for the Bimyah app.
import { createClient } from '@supabase/supabase-js';
import type { Database } from './types';

// Session storage that survives embedded webviews (Ronya 2026-11-04:
// sign-in failed inside the Yapin' activity). The default supabase-js
// storage is raw localStorage, which embedded third-party webviews can
// block outright (access throws) or silently drop, so a successful
// sign-in never sticks and the player bounces back to signed-out. This
// adapter probes localStorage once and falls back to in-memory storage
// when it is unusable: sign-in then works for the life of the webview
// session even where persistence is blocked. In a normal browser (and
// in partitioned-but-working iframe storage) localStorage is used as
// before, so sessions still persist across visits.
const memoryStore = new Map<string, string>();
let localStorageUsable: boolean | null = null;
function probeLocalStorage(): boolean {
  if (localStorageUsable !== null) return localStorageUsable;
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      localStorageUsable = false;
      return false;
    }
    const probeKey = '__bimyah_storage_probe__';
    window.localStorage.setItem(probeKey, '1');
    window.localStorage.removeItem(probeKey);
    localStorageUsable = true;
  } catch {
    localStorageUsable = false;
  }
  return localStorageUsable;
}
// Embedded webviews can also hang the auth client's cross-context lock
// (Ronya 2026-11-04, second report): in the Yapin' activity the sign-in
// button did nothing at all, no error, because supabase-js by default
// serializes auth operations through the browser LockManager
// (navigator.locks), and in embedded/framed webviews that lock request
// can never settle, so signInWithPassword never fires its request.
// His guest name surviving proved local storage itself works there.
// Fix: when the app is running framed (an activity or any iframe), use
// a no-op lock so auth calls proceed directly; top-level browsing keeps
// the default LockManager, so normal multi-tab behavior is unchanged.
function isFramed(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}
/* Framed contexts cannot use the browser LockManager (it can hang
   there, see above), but a pure no-op lock lets a token refresh and
   a sign-out run concurrently in the same tab, and the refresh can
   rewrite the session storage after sign-out removed it,
   resurrecting the signed-out session (audit 2026-12-18 #55).
   Serialize auth operations on an in-process promise chain instead:
   no LockManager, so nothing hangs waiting on the frame, but
   operations in this tab still run one at a time. Exported under
   its old name for the room client. */
const lockChains = new Map<string, Promise<unknown>>();
const noopLock = async <T>(
  name: string,
  _acquireTimeout: number,
  fn: () => Promise<T>,
): Promise<T> => {
  const previous = lockChains.get(name) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  // Keep the chain alive without leaking rejections into later runs.
  lockChains.set(
    name,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return await run;
};

/* Both stores are kept in sync on every operation (audit
   2026-12-18 #79). A write that lands in localStorage clears any
   memory copy, so reads never prefer a stale one. A write that
   falls back to memory (quota, blocked webview storage) marks the
   key memory-authoritative, so a stale localStorage session cannot
   shadow the newer one. A removal that fails in localStorage
   leaves a tombstone, so the removed session cannot be read back
   in this tab after sign-out. */
const memoryAuthoritative = new Set<string>();
const removalTombstones = new Set<string>();

/* Persistent invalidation sentinel (audit 2026-12-25 #51): the
   in-memory tombstone above dies with the tab, so a localStorage
   removal that failed (quota, blocked webview) resurrects the
   session on reload or in another tab. Writing a small sentinel
   key before removal, honored on every read, makes the
   invalidation survive both. A successful setItem clears it. */
function sentinelKey(key: string): string {
  return `${key}__bimyah_invalidated`;
}
function hasSentinel(key: string): boolean {
  if (!probeLocalStorage()) return false;
  try {
    return window.localStorage.getItem(sentinelKey(key)) !== null;
  } catch {
    return false;
  }
}
function writeSentinel(key: string): void {
  if (!probeLocalStorage()) return;
  try {
    window.localStorage.setItem(sentinelKey(key), String(Date.now()));
  } catch {
    /* in-memory tombstone still covers this tab */
  }
}
function clearSentinel(key: string): void {
  if (!probeLocalStorage()) return;
  try {
    window.localStorage.removeItem(sentinelKey(key));
  } catch {
    /* a stale sentinel only forces a fresh sign-in */
  }
}

export const authStorage = {
  getItem: (key: string): string | null => {
    if (memoryAuthoritative.has(key) && memoryStore.has(key)) {
      return memoryStore.get(key) ?? null;
    }
    if (removalTombstones.has(key) || hasSentinel(key)) return null;
    if (probeLocalStorage()) {
      try {
        const value = window.localStorage.getItem(key);
        if (value !== null) return value;
      } catch {
        /* fall through to memory */
      }
    }
    return memoryStore.get(key) ?? null;
  },
  setItem: (key: string, value: string): void => {
    if (probeLocalStorage()) {
      try {
        window.localStorage.setItem(key, value);
        clearSentinel(key);
        memoryStore.delete(key);
        memoryAuthoritative.delete(key);
        removalTombstones.delete(key);
        return;
      } catch {
        /* fall through to memory */
      }
    }
    memoryStore.set(key, value);
    memoryAuthoritative.add(key);
    removalTombstones.delete(key);
    // The stale localStorage copy must not shadow this newer
    // memory value in another tab or after reload (#51).
    writeSentinel(key);
  },
  removeItem: (key: string): void => {
    memoryStore.delete(key);
    memoryAuthoritative.delete(key);
    // Sentinel first (#51): if the removal below fails, the
    // sentinel still invalidates the stale copy everywhere.
    writeSentinel(key);
    if (probeLocalStorage()) {
      try {
        window.localStorage.removeItem(key);
        clearSentinel(key);
        removalTombstones.delete(key);
        return;
      } catch {
        /* sentinel + tombstone keep the stale copy unreadable */
      }
    }
    removalTombstones.add(key);
  },
};

export function supabaseEnv() {
  const url = import.meta.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error('Missing Supabase environment variables.');
  return { url, key };
}
export { isFramed, noopLock };

function createSupabaseClient() {
  // Use import.meta.env for client-side (Vite build-time replacement)
  // Fall back to process.env for SSR (server-side rendering)
  const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const SUPABASE_PUBLISHABLE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;

  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error(
      'Missing Supabase environment variables. Ensure SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or VITE_ prefixed versions) are set in your .env file.'
    );
  }

  return createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      // Never adopt session tokens from the URL fragment on an
      // arbitrary route: a crafted link could silently sign the
      // victim in as the attacker (audit 2026-12-18 #22). The one
      // legitimate fragment flow, password recovery, is handled
      // explicitly on /reset-password.
      detectSessionInUrl: false,
      storage: authStorage,
      ...(isFramed() ? { lock: noopLock } : {}),
    }
  });
}

let _supabase: ReturnType<typeof createSupabaseClient> | undefined;

// Import the supabase client like this:
// import { supabase } from "@/integrations/supabase/client";
export const supabase = new Proxy({} as ReturnType<typeof createSupabaseClient>, {
  get(_, prop, receiver) {
    if (!_supabase) _supabase = createSupabaseClient();
    return Reflect.get(_supabase, prop, receiver);
  },
});

