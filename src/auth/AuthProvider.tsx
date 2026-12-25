import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

export type Profile = {
  id: string;
  display_name: string;
  avatar_url: string | null;
};

type AuthContextValue = {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  /** Server-checked admin role (user_roles), never a client-side email match. */
  isAdmin: boolean;
  /** False while the admin check for the current user is still running. */
  adminChecked: boolean;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

/* Identity-bearing local state must not pass to the next user of a
   shared browser. Layout preferences and tutorial progress stay;
   seat claims, reentry codes, guest identity, stored game state,
   push opt-in binding and any pending referrer go. */
const IDENTITY_OWNER_KEY = "bimyah_identity_owner";

function clearIdentityLocalState(preserveReferrer = false) {
  try {
    const exact = new Set([
      ...(preserveReferrer ? [] : ["bimyah_referrer"]),
      "bimyah_guest_name",
      "bimyah_last_name",
      "bimyah_last_room",
      "bimyah_push",
      "bimyah_push_user",
      // Anonymous room session, its age stamp, and the whitelist
      // acknowledgement are identity state too (audit 2026-12-25
      // #10/#11): leaving them lets the next user of a shared
      // browser inherit the previous player's seat-topic rights.
      "bimyah-room-auth",
      "bimyah-room-auth-stamp",
      "bimyah_whitelist_ack_pending",
      IDENTITY_OWNER_KEY,
    ]);
    const prefixes = [
      "bimyah_identity_",
      "bimyah_me_",
      "bimyah_name_",
      "bimyah_reentry_",
      // Raw host rehost tokens (audit #10/#11).
      "bimyah_rehost_",
      "bimyah_seat_",
      "bimyah_state_",
    ];
    for (const store of [window.localStorage, window.sessionStorage]) {
      const doomed: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && (exact.has(k) || prefixes.some((p) => k.startsWith(p)))) {
          doomed.push(k);
        }
      }
      for (const k of doomed) store.removeItem(k);
    }
  } catch {
    /* storage blocked: nothing to clear */
  }
  // Sign the anonymous room client out as well, so its in-memory
  // session cannot be reused after the stored copy is gone.
  void import("@/game/roomClient")
    .then((m) => m.clearRoomSession({ clearRehost: true }))
    .catch(() => {});
  // Destroy any live game session too (audit 2026-12-25 #22/#53):
  // clearing storage alone leaves the in-memory session pinging and
  // re-persisting seat state for the next user of this browser.
  void import("@/game/sessionStore")
    .then((m) => m.dropAllSessions())
    .catch(() => {});
}

/** True when identity-bearing state on this browser was written by
 * a different account than the one now signing in, including the
 * first sign-in of a fresh page load after the previous session
 * ended elsewhere (audit #144). */
function identityOwnerMismatch(newUserId: string | null): boolean {
  if (!newUserId) return false;
  try {
    const owner = window.localStorage.getItem(IDENTITY_OWNER_KEY);
    return !!owner && owner !== newUserId;
  } catch {
    return false;
  }
}

function rememberIdentityOwner(newUserId: string | null) {
  if (!newUserId) return;
  try {
    window.localStorage.setItem(IDENTITY_OWNER_KEY, newUserId);
  } catch {
    /* ignore */
  }
}

/* Revoke this device's push binding so the next user of a shared
   browser does not keep receiving the previous account's pushes
   (audit 2026-12-18 #16). With deleteServerRow, the server row is
   deleted first; that only works while still signed in as the
   account that owns the row, so signOut calls this before
   supabase.auth.signOut. The browser unsubscribe runs either way:
   a dead endpoint receives nothing even if the row survives.
   Best effort and time-boxed so sign-out can never hang on it. */
async function revokePushDevice(deleteServerRow: boolean) {
  const work = (async () => {
    try {
      const { Push } = await import("@/lib/push");
      const endpoint = await Push.currentEndpoint();
      if (endpoint && deleteServerRow) {
        try {
          const { deletePushSubscription } = await import("@/lib/rpc/push.functions");
          await deletePushSubscription({ data: { endpoint } });
        } catch {
          /* browser unsubscribe below still stops delivery */
        }
      }
      await Push.unsubscribeBrowser();
    } catch {
      /* push unsupported or blocked: nothing bound */
    }
    try {
      window.localStorage.removeItem("bimyah_push");
      window.localStorage.removeItem("bimyah_push_user");
    } catch {
      /* ignore */
    }
  })();
  await Promise.race([
    work,
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminChecked, setAdminChecked] = useState(false);
  // Generation counter: bumped on every identity change so a slow
  // profile/session/admin result for the previous account can never
  // overwrite the current one (audit 2026-12-18 #65).
  const generationRef = useRef(0);
  const adminCheckedRef = useRef(false);

  async function fetchProfile(uid: string, generation: number) {
    const { data } = await supabase
      .from("profiles")
      .select("id, display_name, avatar_url")
      .eq("id", uid)
      .maybeSingle();
    if (generationRef.current !== generation) return;
    setProfile((data as Profile | null) ?? null);
  }

  async function checkAdmin(generation: number) {
    try {
      const { getMyAdminStatus } = await import("@/lib/rpc/adminStatus.functions");
      const status = await getMyAdminStatus();
      if (generationRef.current !== generation) return;
      setIsAdmin(!!status?.isAdmin);
      if (generationRef.current === generation) adminCheckedRef.current = true;
    } catch {
      if (generationRef.current !== generation) return;
      setIsAdmin(false);
    } finally {
      if (generationRef.current === generation) {
        setAdminChecked(true);
      }
    }
  }

  async function claimPendingReferral(currentUser: User) {
    if (typeof window === "undefined") return;
    // localStorage access itself can throw in embedded webviews with
    // blocked storage (Yapin' activity), so the reads live inside the
    // try as well; this stays best-effort either way.
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem("bimyah_referrer");
    } catch {
      return;
    }
    if (!raw) return;
    const clear = () => {
      try {
        window.localStorage.removeItem("bimyah_referrer");
      } catch {
        /* ignore */
      }
    };
    // The referrer is stored as { username, at } at visit time and
    // only binds to an account created after that visit, within a
    // week (audit 2026-12-18 #66/#124). A signed-out existing member
    // opening a referral link must not silently gain a sponsor, and
    // a legacy bare-username value carries no visit time, so it is
    // dropped rather than claimed.
    let username: string | null = null;
    let visitedAt = NaN;
    try {
      const parsed = JSON.parse(raw) as { username?: unknown; at?: unknown };
      if (typeof parsed?.username === "string") username = parsed.username;
      if (typeof parsed?.at === "number") visitedAt = parsed.at;
    } catch {
      /* legacy format: no timestamp, not claimable */
    }
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const SKEW_MS = 5 * 60 * 1000;
    const createdAt = Date.parse(currentUser.created_at ?? "");
    const now = Date.now();
    if (
      !username ||
      !Number.isFinite(visitedAt) ||
      !Number.isFinite(createdAt) ||
      visitedAt > now + SKEW_MS ||
      now - visitedAt > WEEK_MS ||
      createdAt < visitedAt - SKEW_MS ||
      createdAt - visitedAt > WEEK_MS
    ) {
      clear();
      return;
    }
    try {
      const { claimReferral } = await import("@/lib/rpc/referrals.functions");
      await claimReferral({ data: { username } });
    } catch {
      /* ignore, best effort */
    } finally {
      clear();
    }
  }

  // Install a fetch interceptor that attaches the current Supabase access token
  // to all server-fn calls (so requireSupabaseAuth middleware works).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const w = window as unknown as { __serverFnFetchPatched?: boolean };
    if (w.__serverFnFetchPatched) return;
    w.__serverFnFetchPatched = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      try {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : (input as Request).url;
        if (url && url.includes("/_serverFn/")) {
          const { data } = await supabase.auth.getSession();
          const token = data.session?.access_token;
          if (token) {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            if (!headers.has("authorization")) {
              headers.set("authorization", `Bearer ${token}`);
            }
            return originalFetch(input, { ...init, headers });
          }
        }
      } catch {
        /* fall through to default fetch */
      }
      return originalFetch(input, init);
    };
  }, []);

  useEffect(() => {
    // CRITICAL: subscribe before fetching session.
    let lastUserId: string | null = null;
    let authEventSeen = false;
    const { data: sub } = supabase.auth.onAuthStateChange((event, newSession) => {
      authEventSeen = true;
      const newUserId = newSession?.user?.id ?? null;
      const previousUserId = lastUserId;

      // Always keep the session token fresh so server-fn calls stay authed,
      // but skip user/profile re-fetches when identity hasn't changed.
      // TOKEN_REFRESHED + INITIAL_SESSION fire periodically and would
      // otherwise cause unnecessary re-renders.
      setSession(newSession);

      if (newUserId === lastUserId && event !== "SIGNED_OUT") {
        // Retry a failed admin check on the next same-identity event
        // instead of leaving admin surfaces closed until reload.
        if (newUserId && !adminCheckedRef.current) {
          const generation = generationRef.current;
          setTimeout(() => void checkAdmin(generation), 0);
        }
        return;
      }
      lastUserId = newUserId;
      const generation = ++generationRef.current;

      // Identity changed (sign-out, or a different account without an
      // intervening sign-out): the previous account's push binding
      // and identity-bearing local state go with it. The server push
      // row can only be deleted as its owner, so after a switch the
      // browser unsubscribe is what stops delivery to this device;
      // the explicit signOut path deletes the row first.
      let pushBoundToOther = false;
      try {
        const bound = window.localStorage.getItem("bimyah_push_user");
        pushBoundToOther = !!bound && bound !== newUserId;
      } catch {
        /* ignore */
      }
      if (
        (previousUserId && previousUserId !== newUserId) ||
        pushBoundToOther ||
        identityOwnerMismatch(newUserId)
      ) {
        void revokePushDevice(false);
        clearIdentityLocalState(!previousUserId);
      }
      rememberIdentityOwner(newUserId);

      // Clear the previous identity immediately; never show one
      // account's profile under another account's session.
      setUser(newSession?.user ?? null);
      setProfile(null);
      setIsAdmin(false);
      adminCheckedRef.current = !newUserId;
      setAdminChecked(!newUserId);
      if (newSession?.user) {
        const currentUser = newSession.user;
        // Defer to avoid deadlocks per Supabase guidance.
        setTimeout(() => {
          void fetchProfile(currentUser.id, generation);
          void claimPendingReferral(currentUser);
          void checkAdmin(generation);
        }, 0);
      }
    });

    void supabase.auth.getSession().then(({ data }) => {
      // A newer auth event already settled identity; this older
      // snapshot must not overwrite it.
      if (authEventSeen) {
        setLoading(false);
        return;
      }
      authEventSeen = true;
      const generation = ++generationRef.current;
      // First identity of this page load: if the stored identity
      // state belongs to a different account, clear it before any
      // room rejoin can present the previous player's seat claim
      // (audit #144). A pending referrer survives for a genuinely
      // new signup.
      if (identityOwnerMismatch(data.session?.user?.id ?? null)) {
        void revokePushDevice(false);
        clearIdentityLocalState(true);
      }
      rememberIdentityOwner(data.session?.user?.id ?? null);
      setSession(data.session);
      setUser(data.session?.user ?? null);
      lastUserId = data.session?.user?.id ?? null;
      if (data.session?.user) {
        const currentUser = data.session.user;
        void fetchProfile(currentUser.id, generation);
        void claimPendingReferral(currentUser);
        void checkAdmin(generation);
      } else {
        adminCheckedRef.current = true;
        setAdminChecked(true);
      }
      setLoading(false);
    });

    return () => sub.subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function signOut() {
    // Delete this device's push row while still signed in as its
    // owner, and unsubscribe the browser, before the session ends.
    await revokePushDevice(true);
    await supabase.auth.signOut();
    generationRef.current++;
    setSession(null);
    setUser(null);
    setProfile(null);
    setIsAdmin(false);
    adminCheckedRef.current = true;
    setAdminChecked(true);
    clearIdentityLocalState();
  }

  async function refreshProfile() {
    if (user) await fetchProfile(user.id, generationRef.current);
  }

  return (
    <AuthContext.Provider
      value={{ user, session, profile, loading, isAdmin, adminChecked, signOut, refreshProfile }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
