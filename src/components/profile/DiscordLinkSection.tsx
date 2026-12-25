import { useEffect, useState } from "react";
import { Link2, Unlink } from "lucide-react";
import { useAuth } from "@/auth/AuthProvider";
import { supabase } from "@/integrations/supabase/client";
import { LiquidMetalButton } from "@/components/ui/liquid-metal-button";

type LinkRow = {
  discord_user_id: string;
  discord_username: string | null;
  created_at: string;
};

type RedeemResult = {
  ok: boolean;
  error?: string;
  discord_username?: string | null;
};

const ERROR_TEXT: Record<string, string> = {
  invalid_code: "That code doesn't look right. Check it and try again.",
  code_used: "That code has already been used. Run /link in Discord for a fresh one.",
  code_expired: "That code expired. Run /link in Discord for a fresh one.",
  already_linked:
    "This Bimyah account is already linked to a Discord account. Unlink it first if you want to switch.",
  discord_taken: "That Discord account is already linked to a different Bimyah account.",
  not_signed_in: "You need to be signed in to link accounts.",
  too_many_attempts: "Too many tries. Wait a bit, then run /link for a fresh code.",
  reauth_required:
    "For your security, confirm your password to continue. Linking and unlinking need a fresh sign-in.",
};

/**
 * Connections block companion to YapinLinkSection: link this Bimyah
 * account to a Discord account. The Bimyah Discord bot's /link command
 * answers with a private (ephemeral) one-time code; redeeming it here
 * (signed in, which proves this account is yours) stores the pairing
 * in discord_links, and the bot can then answer /profile in Discord
 * with this account's stats.
 */
export function DiscordLinkSection() {
  const { user } = useAuth();
  const [link, setLink] = useState<LinkRow | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Two-step redemption (audit M1): preview whose account the code
  // belongs to and require explicit confirmation before linking.
  const [pendingName, setPendingName] = useState<string | null>(null);
  // Audit 2026-12-25 #13/#51 pairing: the server requires a session
  // created within 30 minutes for link/unlink and returns
  // reauth_required otherwise. Prompt for the password (a fresh
  // sign-in), then retry the pending action.
  const [reauthAction, setReauthAction] = useState<"redeem" | "unlink" | null>(null);
  const [password, setPassword] = useState("");

  useEffect(() => {
    if (!user) return;
    void (async () => {
      const { data } = await supabase
        .from("discord_links")
        .select("discord_user_id, discord_username, created_at")
        .eq("bimyah_user_id", user.id)
        .maybeSingle();
      setLink((data as LinkRow | null) ?? null);
      setLoaded(true);
    })();
  }, [user]);

  async function preview() {
    const value = code.trim();
    if (!value || busy) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const { data, error } = await supabase.rpc("preview_discord_link" as never, {
        p_code: value,
      } as never);
      if (error) throw error;
      const res = data as RedeemResult | null;
      if (!res?.ok) {
        throw new Error(
          ERROR_TEXT[res?.error ?? ""] ?? "Something went wrong. Try again.",
        );
      }
      setPendingName(res.discord_username ?? "unknown");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function redeem() {
    const value = code.trim();
    if (!value || busy || pendingName === null) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const { data, error } = await supabase.rpc("redeem_discord_link", {
        p_code: value,
      });
      if (error) throw error;
      const res = data as RedeemResult | null;
      if (res?.error === "reauth_required") {
        setReauthAction("redeem");
        setErr(ERROR_TEXT.reauth_required);
        return;
      }
      if (!res?.ok) {
        throw new Error(
          ERROR_TEXT[res?.error ?? ""] ?? "Something went wrong. Try again.",
        );
      }
      setCode("");
      setPendingName(null);
      setMsg(
        res.discord_username
          ? `Linked to Discord user ${res.discord_username}. The Bimyah bot can now show your profile there.`
          : "Linked. The Bimyah bot can now show your profile in Discord.",
      );
      if (user) {
        const { data: row } = await supabase
          .from("discord_links")
          .select("discord_user_id, discord_username, created_at")
          .eq("bimyah_user_id", user.id)
          .maybeSingle();
        setLink((row as LinkRow | null) ?? null);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const { data, error } = await supabase.rpc("unlink_discord");
      if (error) throw error;
      const res = data as RedeemResult | null;
      if (res?.error === "reauth_required") {
        setReauthAction("unlink");
        setErr(ERROR_TEXT.reauth_required);
        return;
      }
      if (!res?.ok) {
        throw new Error(
          ERROR_TEXT[res?.error ?? ""] ?? "Something went wrong. Try again.",
        );
      }
      setLink(null);
      setMsg("Discord account unlinked. Discord sign-in will no longer open this account.");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmReauth() {
    if (!reauthAction || busy) return;
    if (!user?.email) {
      setErr(
        "This account has no email password. Sign out, sign back in, then try again right away.",
      );
      return;
    }
    if (!password) return;
    setBusy(true);
    setErr(null);
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: user.email,
        password,
      });
      if (error) throw new Error("That password did not match. Try again.");
      const action = reauthAction;
      setReauthAction(null);
      setPassword("");
      setBusy(false);
      if (action === "redeem") await redeem();
      else await unlink();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  if (!user || !loaded) return null;

  // Rendered inside the profile page's combined Connections section
  // (Ronya 2026-11-10): the section supplies the header, the shared
  // explanation, and this platform's logo, so this component is just
  // the link state + code field.
  return (
    <div>
      {link ? (
        <>
          <p className="mt-3 text-sm text-white/80">
            Linked to Discord user{" "}
            <span className="font-display text-white">
              {link.discord_username ?? "unknown"}
            </span>
          </p>
          <button
            type="button"
            onClick={() => void unlink()}
            disabled={busy}
            className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-white/20 bg-black/40 px-4 py-2 text-sm text-white/80 transition hover:border-white/40 hover:text-white disabled:opacity-50"
          >
            <Unlink className="h-4 w-4" /> Unlink Discord
          </button>
        </>
      ) : (
        <>
          <input
            value={code}
            onChange={(e) => { setCode(e.target.value.toUpperCase()); setPendingName(null); }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void (pendingName === null ? preview() : redeem());
            }}
            placeholder="Link code from the bot"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="mt-3 w-full rounded-lg border border-white/20 bg-black/40 px-4 py-2 font-display tracking-[0.2em] text-white placeholder:tracking-normal placeholder:text-white/30"
          />
          {pendingName === null ? (
            <LiquidMetalButton
              type="button"
              onClick={() => void preview()}
              disabled={busy || !code.trim()}
              className="btn-3d btn-3d-gold mt-3 inline-flex w-full items-center justify-center gap-2 text-sm"
            >
              <Link2 className="h-4 w-4" /> Link Discord
            </LiquidMetalButton>
          ) : (
            <div className="mt-3 rounded-lg border border-amber-300/40 bg-amber-300/10 p-3 text-sm text-white/85">
              <p>
                Link Discord user <span className="font-display text-white">{pendingName}</span> to
                this Bimyah account? Only confirm if this code came from your own
                /link in Discord. Anyone who gave you a code could use it to reach
                your account.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => setPendingName(null)}
                  disabled={busy}
                  className="btn-3d btn-3d-dark flex-1 rounded-lg px-4 py-2 text-sm disabled:opacity-50"
                >
                  Cancel
                </button>
                <LiquidMetalButton
                  type="button"
                  onClick={() => void redeem()}
                  disabled={busy}
                  className="btn-3d btn-3d-gold flex-1 text-sm disabled:opacity-50"
                >
                  Yes, link {pendingName}
                </LiquidMetalButton>
              </div>
            </div>
          )}
        </>
      )}

      {reauthAction && (
        <div className="mt-3 rounded-lg border border-amber-300/40 bg-amber-300/10 p-3 text-sm text-white/85">
          <p>Confirm your password to finish {reauthAction === "redeem" ? "linking" : "unlinking"}.</p>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void confirmReauth(); }}
            placeholder="Your password"
            autoComplete="current-password"
            className="mt-3 w-full rounded-lg border border-white/20 bg-black/40 px-4 py-2 text-white placeholder:text-white/30"
          />
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => { setReauthAction(null); setPassword(""); setErr(null); }}
              disabled={busy}
              className="btn-3d btn-3d-dark flex-1 rounded-lg px-4 py-2 text-sm disabled:opacity-50"
            >
              Cancel
            </button>
            <LiquidMetalButton
              type="button"
              onClick={() => void confirmReauth()}
              disabled={busy || !password}
              className="btn-3d btn-3d-gold flex-1 text-sm disabled:opacity-50"
            >
              Confirm
            </LiquidMetalButton>
          </div>
        </div>
      )}

      {msg && <div className="mt-3 text-xs text-emerald-400">{msg}</div>}
      {err && (
        <div className="mt-3 text-xs text-[var(--player-red)]">{err}</div>
      )}
    </div>
  );
}
