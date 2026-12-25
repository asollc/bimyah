import { useNavigate, Link } from "@tanstack/react-router";
import { LiquidMetalButton } from "@/components/ui/liquid-metal-button";
import { useEffect, useState } from "react";
import { registerSession } from "@/game/sessionStore";
import { saveIdentity } from "@/game/persistence";
import {
  saveReentryCode,
  loadReentryRecord,
  loadLastRoom,
  saveSeatClaim,
} from "@/game/reentry";
import { useAuth } from "@/auth/AuthProvider";

export function JoinPicker({ onCancel }: { onCancel: () => void }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [step, setStep] = useState<"room" | "reentry">("room");
  const [code, setCode] = useState("");
  const [reentry, setReentry] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [rejoining, setRejoining] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Stored code for this room, held out of the visible field
  // (audit 2026-12-25 #69): it is submitted directly on Rejoin
  // unless the player types a different code.
  const [storedCode, setStoredCode] = useState<string | null>(null);

  useEffect(() => {
    const last = loadLastRoom();
    if (last && /^\d{4}$/.test(last)) setCode(last);
  }, []);

  async function startReentry() {
    if (code.length !== 4) return;
    setErr(null);
    setVerifying(true);
    try {
      const tempId = `verify_${Math.random().toString(36).slice(2, 8)}`;
      const session = await (await import("@/game/realtime")).joinGame(code, tempId);
      const state = session.getState();
      const instanceId = session.roomInstanceId ?? null;
      session.destroy();
      if (!state) {
        setErr("Could not load room");
        setVerifying(false);
        return;
      }
      const stored = loadReentryRecord(code);
      // Only offer the stored code for the same room instance
      // (#179); a reused room code gets manual entry only.
      setStoredCode(
        stored && (!stored.instanceId || stored.instanceId === instanceId)
          ? stored.code
          : null,
      );
      setStep("reentry");
      setVerifying(false);
    } catch {
      setErr("Room not found. Check the code.");
      setVerifying(false);
    }
  }

  async function rejoinGame() {
    const effectiveCode = reentry.length === 4 ? reentry : storedCode;
    if (!effectiveCode || effectiveCode.length !== 4) return;
    setErr(null);
    setRejoining(true);
    try {
      const { joinGame, waitForReclaimAck } = await import("@/game/realtime");
      const tempId = `rejoin_${Math.random().toString(36).slice(2, 8)}`;
      const probe = await joinGame(code, tempId);
      const state = probe.getState();
      if (!state) {
        setErr("Could not load room");
        probe.destroy();
        setRejoining(false);
        return;
      }
      // Host-verified reclaim (2026-12-12 security audit, findings
      // 4/14): reentry codes are never broadcast, so the probe state
      // cannot tell us which seat the code belongs to. Send the code
      // to the host and adopt a seat only when the host acks it.
      const requestId = `rq_${Math.random().toString(36).slice(2, 14)}`;
      probe.sendIntent({ kind: "reclaimSeat", code: effectiveCode, requestId });
      const ack = await waitForReclaimAck(probe, requestId);
      if (!ack) {
        setErr("Reentry code not recognized");
        probe.destroy();
        setRejoining(false);
        return;
      }
      // Reconnect as the seat itself so the host maps this connection to
      // the existing player (same reclaim pattern as the /join page).
      probe.destroy();
      const session = await joinGame(code, ack.playerId);
      registerSession(session);
      sessionStorage.setItem(`bimyah_me_${code}`, ack.playerId);
      sessionStorage.setItem(`bimyah_name_${code}`, ack.name);
      saveIdentity(code, {
        meId: ack.playerId,
        name: ack.name,
        role: "joiner",
        accountId: user?.id ?? null,
        instanceId: session.roomInstanceId ?? null,
      });
      saveReentryCode(code, effectiveCode, session.roomInstanceId ?? null);
      if (ack.seat) saveSeatClaim(code, { seat: ack.seat, playerId: ack.playerId });
      const { saveLastRoom } = await import("@/game/reentry");
      saveLastRoom(code);
      void navigate({ to: "/game/$gameId", params: { gameId: code } });
    } catch {
      setErr("Could not connect. Try again.");
      setRejoining(false);
    }
  }

  if (step === "reentry") {
    return (
      <>
        <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
          Your Reentry Code
        </div>
        <input
          autoFocus
          type="password"
          autoComplete="off"
          inputMode="numeric"
          value={reentry}
          onChange={(e) => setReentry(e.target.value.replace(/\D/g, "").slice(0, 4))}
          placeholder={storedCode ? "Saved code ready" : "0000"}
          className="rounded-lg border border-[var(--mint)]/40 bg-black/40 px-4 py-3 text-center font-mono text-3xl tracking-[0.5em] text-white placeholder:text-white/30 placeholder:text-base placeholder:tracking-normal"
        />
        {storedCode && reentry.length === 0 && (
          <div className="text-center text-xs text-white/50">
            Your saved code for this room will be used. Type a code to use a
            different one.
          </div>
        )}
        {err && <div className="text-center text-xs text-[var(--player-red)]">{err}</div>}
        <LiquidMetalButton
          onClick={rejoinGame}
          disabled={(reentry.length !== 4 && !storedCode) || rejoining}
          className="btn-3d btn-3d-mint w-full text-sm disabled:opacity-40"
        >
          {rejoining ? "Rejoining…" : "Rejoin Game"}
        </LiquidMetalButton>
        <button
          onClick={() => {
            setStep("room");
            setErr(null);
          }}
          className="text-xs text-white/50"
        >
          Back
        </button>
      </>
    );
  }

  return (
    <>
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Enter 4-Digit Room Code
      </div>
      <input
        autoFocus
        inputMode="numeric"
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
        placeholder="0000"
        className="rounded-lg border border-[var(--mint)]/40 bg-black/40 px-4 py-3 text-center font-mono text-3xl tracking-[0.5em] text-white placeholder:text-white/30"
      />
      {err && <div className="text-center text-xs text-[var(--player-red)]">{err}</div>}
      <Link
        to="/join/$gameId"
        params={{ gameId: code }}
        className={
          code.length === 4
            ? "btn-3d btn-3d-mint w-full text-sm"
            : "btn-3d btn-3d-mint w-full text-sm pointer-events-none opacity-40"
        }
      >
        Join Game
      </Link>
      <LiquidMetalButton
        onClick={startReentry}
        disabled={code.length !== 4 || verifying}
        className="btn-3d btn-3d-dark w-full text-sm disabled:opacity-40"
      >
        {verifying ? "Verifying…" : "Use Reentry Code"}
      </LiquidMetalButton>
      <button onClick={onCancel} className="text-xs text-white/50">Cancel</button>
    </>
  );
}
