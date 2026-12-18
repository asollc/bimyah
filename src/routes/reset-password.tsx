import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { PowLogo } from "@/components/game/Visuals";

export const Route = createFileRoute("/reset-password")({
  head: () => {
    const title = "Reset password - Bimyah!";
    const description = "Choose a new password for your Bimyah! account using the secure recovery link sent to your email.";
    const url = "https://playbimyah.com/reset-password";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:url", content: url },
        { name: "robots", content: "noindex" },
      ],
      links: [{ rel: "canonical", href: url }],
    };
  },
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const navigate = useNavigate();
  const [checking, setChecking] = useState(true);
  const [recoveryVerified, setRecoveryVerified] = useState(false);
  const [signedInEmail, setSignedInEmail] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Password recovery is the one flow that arrives with session
  // tokens in the URL fragment, and it is handled explicitly here
  // and nowhere else (the Supabase client no longer adopts fragment
  // sessions on arbitrary routes, audit 2026-12-18 #22). Recovery
  // proof is the token pair from the emailed link, verified by
  // setSession in this page load and held only in memory: a crafted
  // hash or a sessionStorage flag proves nothing (audit #31/#55),
  // so an ordinary signed-in session must re-enter its current
  // password below instead. Reloading after the link is consumed
  // falls back to that same choice: current password, or request a
  // fresh reset link. Nobody is locked out either way.
  useEffect(() => {
    let cancelled = false;
    try {
      sessionStorage.removeItem("bimyah_pw_recovery");
    } catch {
      /* ignore */
    }
    void (async () => {
      const hash = window.location.hash.startsWith("#")
        ? window.location.hash.slice(1)
        : "";
      const params = new URLSearchParams(hash);
      const accessToken = params.get("access_token");
      const refreshToken = params.get("refresh_token");
      if (params.get("type") === "recovery" && accessToken && refreshToken) {
        // Strip the tokens from the address bar before anything else.
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`,
        );
        const { data, error } = await supabase.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (cancelled) return;
        if (!error && data.user) {
          setRecoveryVerified(true);
          setSignedInEmail(data.user.email ?? null);
        } else {
          setErr("That reset link is expired or already used. Request a new one from the sign-in page.");
        }
        setChecking(false);
        return;
      }
      const { data } = await supabase.auth.getSession();
      if (cancelled) return;
      setSignedInEmail(data.session?.user?.email ?? null);
      setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The auth action runs from the button's click, NOT form submission:
  // embedded activity frames (Yapin') silently block form submissions,
  // which left the old type="submit" button completely dead there
  // (verified live 2026-11-04: no busy state, no error, no navigation,
  // while plain click handlers like Forgot password worked). Enter is
  // routed through the same click path via the form's onKeyDown, and
  // the form onSubmit stays as a fallback for normal browsers.
  function submit(e: React.FormEvent) {
    e.preventDefault();
    void runSubmit();
  }

  async function runSubmit() {
    setErr(null);
    setInfo(null);
    if (password.length < 6) {
      setErr("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      setErr("Passwords do not match.");
      return;
    }
    if (!recoveryVerified && !currentPassword) {
      setErr("Enter your current password, or use the reset link from your email.");
      return;
    }
    setBusy(true);
    try {
      if (!recoveryVerified) {
        // Ordinary session: prove knowledge of the current password
        // before changing it, so a borrowed or stolen session alone
        // cannot take the account over.
        const { data } = await supabase.auth.getUser();
        const email = data.user?.email;
        if (!email) {
          throw new Error("Sign in first, or use the reset link from your email.");
        }
        const { error: reauthError } = await supabase.auth.signInWithPassword({
          email,
          password: currentPassword,
        });
        if (reauthError) {
          throw new Error("Current password did not match. If you forgot it, use the reset link from your email.");
        }
      }
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      setInfo("Password updated! Redirecting\u2026");
      setTimeout(() => void navigate({ to: "/" }), 1200);
    } catch (e) {
      setErr((e as Error).message ?? "Could not update password.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-[calc(100dvh-50px)] w-screen flex-col items-center justify-center px-4 py-6">
      <Link to="/" className="mb-4">
        <PowLogo size={182} />
      </Link>

      <p className="mb-3 text-center text-sm font-display uppercase tracking-widest text-amber-300">
        Set a new password
      </p>

      <div className="w-full max-w-xs rounded-2xl border border-[var(--mint)]/30 bg-black/40 p-5 backdrop-blur">
        {checking ? (
          <div className="text-center text-sm text-white/70">
            Checking your reset link…
          </div>
        ) : !recoveryVerified && !signedInEmail ? (
          <div className="text-center text-sm text-white/70">
            This page needs the password reset link sent to your email.
            <div className="mt-3 text-xs text-white/40">
              Request a new link from the sign-in page if yours expired. If you know your current password, sign in first and come back here to change it.
            </div>
            {err && <div className="mt-3 text-xs text-[var(--player-red)]">{err}</div>}
          </div>
        ) : (
          <form
            onSubmit={submit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void runSubmit();
              }
            }}
            className="flex flex-col gap-2"
          >
            {!recoveryVerified && (
              <input
                type="password"
                required
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Current password"
                className="rounded-lg border border-white/20 bg-black/40 px-4 py-2 font-display text-white placeholder:text-white/30"
              />
            )}
            <input
              type="password"
              required
              minLength={6}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="New password"
              className="rounded-lg border border-white/20 bg-black/40 px-4 py-2 font-display text-white placeholder:text-white/30"
            />
            <input
              type="password"
              required
              minLength={6}
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              placeholder="Confirm new password"
              className="rounded-lg border border-white/20 bg-black/40 px-4 py-2 font-display text-white placeholder:text-white/30"
            />
            {err && <div className="text-center text-xs text-[var(--player-red)]">{err}</div>}
            {info && <div className="text-center text-xs text-emerald-400">{info}</div>}
            <button
              type="button"
              onClick={() => void runSubmit()}
              disabled={busy}
              className="btn-3d btn-3d-mint mt-1 w-full text-sm disabled:opacity-50"
            >
              {busy ? "Saving…" : "Update password"}
            </button>
          </form>
        )}

        <Link
          to="/auth"
          className="mt-3 block text-center text-xs text-white/50 hover:text-white"
        >
          Back to sign in
        </Link>
        <Link
          to="/"
          className="mt-1 block text-center text-xs text-white/50 hover:text-white"
        >
          Back to home
        </Link>
      </div>
    </div>
  );
}
