import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { LiquidMetalButton } from "@/components/ui/liquid-metal-button";
import { useEffect, useRef, useState } from "react";
import {
  joinGame,
  MAX_SPECTATORS,
  waitForReclaimAck,
  waitForSeat,
} from "@/game/realtime";
import { registerSession } from "@/game/sessionStore";
import { saveIdentity } from "@/game/persistence";
import { PLAYER_COLORS, generateReentryCode, nextSeatNumber } from "@/game/engine";
import {
  saveReentryCode,
  loadReentryRecord,
  saveLastRoom,
  saveSeatClaim,
  loadSeatClaim,
} from "@/game/reentry";
import { secureShortId } from "@/lib/secureId";

import { PowLogo } from "@/components/game/Visuals";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { HowToPlayButton } from "@/components/game/HowToPlay";
import { getMyCosmetics } from "@/lib/rpc/cosmetics.functions";
import { getActiveCardSlotImages, applyDecorOverrides } from "@/game/cosmetics";
import { useAuth } from "@/auth/AuthProvider";
import { getGuestName } from "@/game/guest";
import { GuestNamePrompt } from "@/components/GuestNamePrompt";

export const Route = createFileRoute("/join/$gameId")({
  validateSearch: (
    search: Record<string, unknown> | undefined
  ): { mode?: "play" | "spectate"; invite?: "1" } => ({
    mode: search?.mode === "spectate" ? "spectate" : "play",
    ...(search?.invite === "1" || search?.invite === 1 ? { invite: "1" as const } : {}),
  }),
  head: () => {
    const title = "Join a Bimyah! game";
    const description = "You've been invited to a Bimyah! game. Jump in — it's fast, free, and no turns!";
    const image = "https://playbimyah.com/images/bimyah-social.jpg";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:image", content: image },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
        { name: "twitter:image", content: image },
        { name: "robots", content: "noindex" },
      ],
    };
  },
  component: JoinGame,
});

function deriveJoinName(
  profileName: string | null | undefined,
  email: string | null | undefined,
): string {
  const fromProfile = (profileName ?? "").trim();
  if (fromProfile) return fromProfile.slice(0, 14);
  // Guests have their own (already "_"-prefixed) name in localStorage.
  const guest = getGuestName();
  if (guest) return guest.slice(0, 14);
  const fromEmail = (email ?? "").split("@")[0]?.trim() ?? "";
  if (fromEmail) return fromEmail.slice(0, 14);
  try {
    const stored = localStorage.getItem("bimyah_last_name")?.trim();
    if (stored) return stored.slice(0, 14);
  } catch {
    /* ignore */
  }
  return "Player";
}

function JoinGame() {
  const { gameId } = Route.useParams();
  const { mode, invite } = Route.useSearch();
  // Arrived through a share invite (Ronya 2026-11-03): a signed-out
  // visitor takes a PENDING seat and chooses Login or Play as Guest
  // inside the room, over their hand. The match cannot start until
  // they choose.
  const isInvite = invite === "1";
  const navigate = useNavigate();
  const { user, profile, loading: authLoading } = useAuth();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tournamentLocked, setTournamentLocked] = useState(false);
  const [needsGuestName, setNeedsGuestName] = useState(false);
  const startedRef = useRef(false);

  useEffect(() => {
    if (authLoading) return;
    // Signed-in user OR an existing guest can join. Otherwise, ask for a
    // guest display name first. Invite-link arrivals skip the prompt:
    // they choose inside the room instead (see the pending branch in
    // join()).
    if (!user && !getGuestName() && !isInvite) {
      setNeedsGuestName(true);
      return;
    }
    // For signed-in users, wait for the profile (with display_name) to load
    // before joining — otherwise the join falls back to the email prefix and
    // the player ends up seated under the wrong name (and can be duplicated
    // if a later mount joins again with the real display name).
    if (user && !profile) return;
    if (!startedRef.current) void join();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, profile, gameId]);

  async function join() {
    if (startedRef.current) return;
    startedRef.current = true;
    setBusy(true);
    setErr(null);
    setTournamentLocked(false);
    try {
      const playerName = deriveJoinName(profile?.display_name, user?.email);
      try {
        localStorage.setItem("bimyah_last_name", playerName);
      } catch {
        /* ignore */
      }

      if (mode === "spectate") {
        const specId = `s_${secureShortId(8)}`;
        const session = await joinGame(gameId, specId, { asSpectator: true });
        const state = session.getState();
        if (!state) {
          setErr("Could not load game");
          setBusy(false);
          session.destroy();
          startedRef.current = false;
          return;
        }
        const viewerCount = (state.spectators ?? []).length;
        if (viewerCount >= MAX_SPECTATORS) {
          setErr("This room already has the maximum number of viewers");
          setBusy(false);
          session.destroy();
          startedRef.current = false;
          return;
        }
        let specAvatar: string | null = null;
        try {
          const cos = await getMyCosmetics();
          specAvatar = cos.avatarUrl;
        } catch {
          /* ignore */
        }
        session.sendIntent({
          kind: "addSpectator",
          spectator: { id: specId, name: playerName, avatarUrl: specAvatar, accountId: user?.id ?? null },
        });
        registerSession(session);
        sessionStorage.setItem(`bimyah_me_${gameId}`, specId);
        sessionStorage.setItem(`bimyah_name_${gameId}`, playerName);
        sessionStorage.setItem(`bimyah_spec_${gameId}`, "1");
        saveIdentity(gameId, {
          meId: specId,
          name: playerName,
          role: "spectator",
          accountId: user?.id ?? null,
          instanceId: session.roomInstanceId ?? null,
        });
        saveLastRoom(gameId);
        void navigate({ to: "/game/$gameId", params: { gameId } });
        return;
      }


      const myId = `p_${secureShortId(8)}`;
      const session = await joinGame(gameId, myId);
      const state = session.getState();
      if (!state) {
        setErr("Could not load game");
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return;
      }

      // Host-verified seat reclaim (2026-12-12 security audit,
      // findings 4/14): reentry codes are never broadcast, and a seat
      // claim or a matching display name is not a credential. The only
      // way back into a seat is the saved reentry code, checked by the
      // host against its authoritative state; we adopt the seat only
      // when the host acks. The stored claim rides along as a hint so
      // a code shared by two seats resolves to ours.
      const savedRecord = loadReentryRecord(gameId);
      const savedReentry = savedRecord?.code ?? null;
      const claimForHint = loadSeatClaim(gameId);
      const hintSeatPresent = !!(
        claimForHint &&
        state.players.some((pl) => pl.id === claimForHint.playerId)
      );
      // Auto-reclaim only for the same room instance (audit
      // 2026-12-25 #179): a stored code from a dead room must not
      // silently claim a planted seat in a new room reusing the
      // code. Legacy records without an instance may auto-reclaim
      // only when the claimed seat itself is present.
      const sameInstance =
        savedRecord?.instanceId != null &&
        session.roomInstanceId != null &&
        savedRecord.instanceId === session.roomInstanceId;
      const mayAutoReclaim =
        savedRecord != null &&
        (sameInstance ||
          (savedRecord.instanceId == null && hintSeatPresent));
      if (mayAutoReclaim && savedReentry && /^\d{4}$/.test(savedReentry)) {
        const claim = claimForHint;
        const hint = hintSeatPresent ? claim?.playerId : undefined;
        let requestId = `rq_${secureShortId(12)}`;
        session.sendIntent({
          kind: "reclaimSeat",
          code: savedReentry,
          playerId: hint,
          requestId,
        });
        let ack = await waitForReclaimAck(session, requestId);
        if (!ack && hint) {
          // Our seat is in the room but the host did not ack: the old
          // session may still look connected (reclaim refuses a seat
          // seen pinging in the last 20s) or the bind lagged. One
          // retry after a short wait before falling through, so a
          // seated player is not told their own game is full
          // (Ronya bug report 2026-12-20).
          await new Promise((r) => setTimeout(r, 2500));
          requestId = `rq_${secureShortId(12)}`;
          session.sendIntent({
            kind: "reclaimSeat",
            code: savedReentry,
            playerId: hint,
            requestId,
          });
          ack = await waitForReclaimAck(session, requestId);
        }
        if (ack) {
          session.destroy();
          const reclaimSession = await joinGame(gameId, ack.playerId);
          registerSession(reclaimSession);
          sessionStorage.setItem(`bimyah_me_${gameId}`, ack.playerId);
          sessionStorage.setItem(`bimyah_name_${gameId}`, ack.name);
          sessionStorage.removeItem(`bimyah_spec_${gameId}`);
          saveIdentity(gameId, {
            meId: ack.playerId,
            name: ack.name,
            role: "joiner",
            accountId: user?.id ?? null,
            instanceId: reclaimSession.roomInstanceId ?? null,
          });
          if (ack.seat) {
            saveSeatClaim(gameId, { seat: ack.seat, playerId: ack.playerId });
          }
          saveReentryCode(gameId, savedReentry, reclaimSession.roomInstanceId ?? null);
          saveLastRoom(gameId);
          void navigate({ to: "/game/$gameId", params: { gameId } });
          return;
        }
        // Code not recognized (or reclaim locked): fall through to the
        // normal join path, which seats us fresh in a lobby and refuses
        // a started game.
      }

      // Already seated (Ronya bug report 2026-12-20): our claimed
      // seat is in the room but reclaim did not ack. Never take a
      // second seat and never report our own seat as "game is full";
      // Try Again re-runs reclaim once the old session looks gone.
      const seatClaim = loadSeatClaim(gameId);
      const freshState = session.getState() ?? state;
      if (
        seatClaim &&
        freshState.players.some((pl) => pl.id === seatClaim.playerId)
      ) {
        setErr(
          "You already have a seat in this game. Wait a few seconds and tap Try Again to reclaim it, or Spectate instead.",
        );
        setTournamentLocked(true);
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return;
      }

      // Tournament lock (Ronya 2026-11-02): once a tournament's first
      // match has been played, its seats belong to the roster from that
      // match. Anyone who could not reclaim a seat above with their
      // reentry code cannot take a seat midway —
      // the host rejects the addPlayer intent as well. Spectating is
      // still open to everyone.
      const tournamentUnderway =
        state.mode === "tournament" &&
        (state.matchNumber > 1 || state.matchHistory.length > 0);
      if (tournamentUnderway) {
        setErr(
          "This tournament is locked to the players from its first match. You can still watch as a spectator.",
        );
        setTournamentLocked(true);
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return;
      }

      if (state.status !== "lobby") {
        setErr(
          "Game already started. Only players who were in this room can rejoin. You can still Spectate.",
        );
        setTournamentLocked(true);
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return;
      }
      const cap = state.maxSeats ?? 4;
      if (state.players.length >= cap) {
        setErr("Game is full. Try Spectate instead");
        setTournamentLocked(true);
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return;
      }

      // Other seats' codes are not broadcast anymore, so uniqueness
      // cannot be checked client-side; the host resolves reclaim by
      // code plus the seat-claim hint.
      const reentryCode = generateReentryCode();

      // Seat confirmation (Ronya bug report 2026-12-20): wait for
      // the host broadcast that includes our seat before entering
      // the game. Navigating on the pre-join snapshot bounced fresh
      // joiners straight back here, where their own taken seat read
      // as "Game is full". A timeout only errors when the latest
      // state proves rejection (started or full without us); a slow
      // host still lets us in and the game page waits for the seat.
      const confirmSeat = async (): Promise<boolean> => {
        if (await waitForSeat(session, myId)) return true;
        const latest = session.getState();
        const rejected =
          !!latest &&
          !latest.players.some((pl) => pl.id === myId) &&
          (latest.status !== "lobby" ||
            latest.players.length >= (latest.maxSeats ?? 4));
        if (!rejected) return true;
        setErr(
          latest && latest.status !== "lobby"
            ? "Game already started. Only players who were in this room can rejoin. You can still Spectate."
            : "Game is full. Try Spectate instead",
        );
        setTournamentLocked(true);
        setBusy(false);
        session.destroy();
        startedRef.current = false;
        return false;
      };

      // Share-invite arrival (Ronya 2026-11-03): a signed-out visitor
      // takes a PENDING seat and chooses Login or Play as Guest inside
      // the room, over their hand. The seat shows as "Joining…" and
      // blocks the match start until the identifyPlayer intent
      // resolves it. The seat claim + reentry code are saved exactly
      // like a normal join, so a reload mid-choice reclaims this seat.
      if (isInvite && !user) {
        const pendingPlayer = {
          id: myId,
          name: "Joining…",
          color: PLAYER_COLORS[state.players.length],
          isBot: false,
          ready: false,
          pendingIdentity: true,
          avatarUrl: null,
          cardBackUrl: null,
          titleUrl: null,
          badgeUrl: null,
          badgeUrl2: null,
          emblemUrl: null,
          emblemUrl2: null,
          victoryUrl: null,
          victoryEffectType: null,
          backgroundUrl: null,
          tabletopUrl: null,
          tableArtUrl: null,
          cardBackUrls: getActiveCardSlotImages(null, null),
          reentryCode,
          seat: nextSeatNumber(state.players),
          piles: [],
          pileLocked: [],
          hand: [],
          openPileIndex: null,
        };
        session.sendIntent({ kind: "addPlayer", player: pendingPlayer });
        registerSession(session);
        sessionStorage.setItem(`bimyah_me_${gameId}`, myId);
        sessionStorage.setItem(`bimyah_name_${gameId}`, pendingPlayer.name);
        sessionStorage.removeItem(`bimyah_spec_${gameId}`);
        saveIdentity(gameId, {
          meId: myId,
          name: pendingPlayer.name,
          role: "joiner",
          accountId: null,
          instanceId: session.roomInstanceId ?? null,
        });
        saveReentryCode(gameId, reentryCode, session.roomInstanceId ?? null);
        saveSeatClaim(gameId, { seat: pendingPlayer.seat, playerId: myId });
        saveLastRoom(gameId);
        if (!(await confirmSeat())) return;
        void navigate({ to: "/game/$gameId", params: { gameId } });
        return;
      }
      let cosmetics: Awaited<ReturnType<typeof getMyCosmetics>> = {
        avatarUrl: null,
        cardBackUrl: null,
        ownedCardBackUrls: [],
        foundingCarder: false,
        titleUrl: null,
        badgeUrl: null,
        badgeUrl2: null,
        emblemUrl: null,
        emblemUrl2: null,
        victoryUrl: null,
        victoryEffectType: null,
        backgroundUrl: null,
        tabletopUrl: null,
        tableArtUrl: null,
      };
      try {
        cosmetics = await getMyCosmetics();
      } catch {
        /* ignore */
      }
      cosmetics = applyDecorOverrides(user?.id ?? null, cosmetics);
      const cardBackUrls = getActiveCardSlotImages(user?.id ?? null, cosmetics.cardBackUrl, {
        urls: cosmetics.ownedCardBackUrls,
        foundingCarder: cosmetics.foundingCarder,
      });
      const newPlayer = {
        id: myId,
        name: playerName,
        color: PLAYER_COLORS[state.players.length],
        isBot: false,
        ready: false,
        accountId: user?.id ?? null,
        ...cosmetics,
        cardBackUrls,
        reentryCode,
        seat: nextSeatNumber(state.players),
        piles: [],
        pileLocked: [],
        hand: [],
        openPileIndex: null,
      };
      session.sendIntent({ kind: "addPlayer", player: newPlayer });
      registerSession(session);
      sessionStorage.setItem(`bimyah_me_${gameId}`, myId);
      sessionStorage.setItem(`bimyah_name_${gameId}`, newPlayer.name);
      sessionStorage.removeItem(`bimyah_spec_${gameId}`);
      saveIdentity(gameId, {
        meId: myId,
        name: newPlayer.name,
        role: "joiner",
        accountId: user?.id ?? null,
        instanceId: session.roomInstanceId ?? null,
      });
      saveReentryCode(gameId, reentryCode, session.roomInstanceId ?? null);
      saveSeatClaim(gameId, { seat: newPlayer.seat, playerId: myId });
      saveLastRoom(gameId);
      if (!(await confirmSeat())) return;
      void navigate({ to: "/game/$gameId", params: { gameId } });
    } catch (e) {
      console.error(e);
      setErr("Could not connect. Check the code.");
      setBusy(false);
      startedRef.current = false;
    }
  }

  return (
    <div className="relative flex min-h-[calc(100dvh-50px)] w-screen flex-col items-center justify-between overflow-x-hidden px-4 py-3">
      <div className="flex w-full items-center justify-between">
        <Link to="/" className="flex items-center gap-1 rounded-full bg-black/40 px-3 py-1.5 text-xs font-display uppercase tracking-widest text-white/80 backdrop-blur hover:bg-black/60 hover:text-white">
          <ArrowLeft className="h-3.5 w-3.5" />
          Home
        </Link>
        <HowToPlayButton />
      </div>

      <div className="flex w-full max-w-xs flex-col items-center gap-4">
        <PowLogo size={286} />
      </div>

      <div className="flex w-full max-w-xs flex-col gap-3">
        <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
          Room <span className="text-[var(--gold)]">{gameId}</span>
        </div>
        {err ? (
          <>
            <div className="text-center text-xs text-[var(--player-red)]">{err}</div>
            <LiquidMetalButton
              onClick={join}
              disabled={busy || authLoading}
              className="btn-3d btn-3d-mint w-full text-base disabled:opacity-50"
            >
              {busy ? "Connecting…" : "Try Again"}
            </LiquidMetalButton>
            {tournamentLocked && (
              <LiquidMetalButton
                onClick={() =>
                  window.location.assign(`/join/${gameId}?mode=spectate`)
                }
                className="btn-3d btn-3d-gold w-full text-base"
              >
                Spectate instead
              </LiquidMetalButton>
            )}
          </>
        ) : (
          <div className="text-center font-display text-sm uppercase tracking-widest text-white/80">
            {mode === "play" ? "Joining game…" : "Joining as spectator…"}
          </div>
        )}
      </div>
      <div />
      {needsGuestName && (
        <GuestNamePrompt
          onCancel={() => void navigate({ to: "/" })}
          onSubmit={() => {
            setNeedsGuestName(false);
            if (!startedRef.current) void join();
          }}
        />
      )}
    </div>
  );
}
