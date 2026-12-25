import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { GameTable } from "@/components/game/GameTable";
import type { ChatMessage, GameState } from "@/game/types";
import { dropSession, getSession, registerSession } from "@/game/sessionStore";
import { joinGame, rehostGame, type PeerSession } from "@/game/realtime";
import {
  clearGame,
  loadIdentity,
  loadState,
  saveIdentity,
  saveState,
} from "@/game/persistence";
import { clearReentryCode } from "@/game/reentry";
import { useAuth } from "@/auth/AuthProvider";

export const Route = createFileRoute("/game/$gameId")({
  head: ({ params }) => {
    const title = "Live Bimyah! match in progress";
    const description = "An active Bimyah! multiplayer match — join with an invite link to play the fast no-turns card race together.";
    const url = `https://playbimyah.com/game/${params.gameId}`;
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
  component: OnlineGame,
});

/* Stored identity/state may only resume a seat for a short window
   and only for the account that owns it (audit 2026-12-18 #123).
   Identity saves refresh updatedAt while the game is open, so the
   window runs from last activity, not from match start. */
const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;

function OnlineGame() {
  const { gameId } = Route.useParams();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const [state, setLocalState] = useState<GameState | null>(null);
  const [meId, setMeId] = useState<string | null>(null);
  const [session, setSession] = useState<PeerSession | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[] | undefined>(undefined);
  const restoringRef = useRef(false);
  // Account the live session was bound to at bootstrap (#178).
  const boundUserRef = useRef<string | null | undefined>(undefined);
  const tornDownRef = useRef(false);

  // ===== Bootstrap session: use in-memory if present, else try to restore =====
  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    const live = getSession(gameId);
    let identity = loadIdentity(gameId);
    let cached = loadState(gameId);

    {
      const fresh =
        !identity ||
        (Number.isFinite(identity.updatedAt) &&
          Date.now() - identity.updatedAt <= RESUME_WINDOW_MS);
      // Resume is bound to the principal that saved the identity
      // (audit 2026-12-25 #53/#124): a signed-in seat resumes only
      // for that account, a guest seat only while still a guest.
      // Legacy records without an account binding fail closed
      // unless the cached seat is present and its account matches
      // the current principal. A live session with no stored
      // identity was cleared by sign-out and is dropped, not
      // adopted.
      let bound = true;
      if (identity) {
        if (identity.accountId !== undefined) {
          bound = identity.accountId === (user?.id ?? null);
        } else {
          const seat = cached?.players.find(
            (player) => player.id === identity?.meId,
          );
          bound = !!seat && (seat.accountId ?? null) === (user?.id ?? null);
        }
      } else if (live) {
        bound = false;
      }
      if (!fresh || !bound) {
        clearGame(gameId);
        clearReentryCode(gameId);
        if (live) dropSession(gameId);
        identity = null;
        cached = null;
        void navigate({ to: "/join/$gameId", params: { gameId } });
        return;
      }
      boundUserRef.current = user?.id ?? null;
    }

    // Seed UI immediately with cached state (if any) so the player sees
    // something instantly while the connection re-establishes.
    if (cached) setLocalState(cached);
    if (identity) setMeId(identity.meId);

    if (live) {
      setSession(live);
      const unsub = live.subscribe((s) => {
        if (!cancelled) setLocalState(s);
      });
      return () => {
        cancelled = true;
        unsub();
      };
    }

    // No live session in memory — likely the page was refreshed, the tab
    // was backgrounded and killed, or the user navigated back in. Try to
    // re-establish using the stored identity + cached state.
    if (!identity) {
      void navigate({ to: "/join/$gameId", params: { gameId } });
      return;
    }

    if (restoringRef.current) return;
    restoringRef.current = true;

    (async () => {
      try {
        let s: PeerSession;
        if (identity.role === "host") {
          if (!cached) {
            void navigate({ to: "/" });
            return;
          }
          s = await rehostGame(gameId, cached, identity.meId);
          // Spectating host (created the room with Spectate): re-announce
          // so the restored state lists us as a spectator again.
          if (sessionStorage.getItem(`bimyah_spec_${gameId}`) === "1") {
            s.sendIntent({
              kind: "addSpectator",
              spectator: { id: identity.meId, name: identity.name },
            });
          }
        } else if (identity.role === "spectator") {
          s = await joinGame(gameId, identity.meId, { asSpectator: true });
          // Re-announce ourselves so the host re-adds us to the spectator list.
          s.sendIntent({
            kind: "addSpectator",
            spectator: { id: identity.meId, name: identity.name },
          });
        } else {
          s = await joinGame(gameId, identity.meId);
        }
        if (cancelled) {
          s.destroy();
          return;
        }
        // Same room code, different room instance (#179): the
        // stored identity belongs to a dead room.
        if (
          identity.instanceId &&
          s.roomInstanceId &&
          identity.instanceId !== s.roomInstanceId
        ) {
          s.destroy();
          clearGame(gameId);
          clearReentryCode(gameId);
          void navigate({ to: "/join/$gameId", params: { gameId } });
          return;
        }
        registerSession(s);
        setSession(s);
        s.subscribe((next) => {
          if (!cancelled) setLocalState(next);
        });
      } catch (err) {
        console.error("Reconnect failed:", err);
        if (!cancelled) {
          void navigate({ to: "/join/$gameId", params: { gameId } });
        }
      } finally {
        restoringRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId, navigate, authLoading]);

  // Relay rooms: chat on its own stream, never inside state.
  useEffect(() => {
    if (!session?.subscribeChat) {
      setChatMessages(undefined);
      return;
    }
    return session.subscribeChat(setChatMessages);
  }, [session]);

  // ===== Persist authoritative state on every update =====
  useEffect(() => {
    if (!state || tornDownRef.current) return;
    saveState(gameId, state, {
      viewerId: meId,
      authoritative: session?.isHost ?? false,
    });
  }, [gameId, state, meId, session]);

  // ===== Persist identity once we know it =====
  useEffect(() => {
    if (!session || !meId || tornDownRef.current) return;
    const name =
      sessionStorage.getItem(`bimyah_name_${gameId}`) ?? "Player";
    const existing = loadIdentity(gameId);
    const role: "host" | "joiner" | "spectator" = session.isHost
      ? "host"
      : existing?.role === "spectator" ||
          sessionStorage.getItem(`bimyah_spec_${gameId}`) === "1"
        ? "spectator"
        : "joiner";
    const record = {
      meId,
      name,
      role,
      accountId: user?.id ?? existing?.accountId ?? null,
      instanceId: session.roomInstanceId ?? existing?.instanceId ?? null,
    };
    saveIdentity(gameId, record);
    // Keep the resume window anchored to last activity while the
    // game stays open, so a long match does not expire mid-play.
    const t = setInterval(() => {
      if (!tornDownRef.current) saveIdentity(gameId, record);
    }, 5 * 60 * 1000);
    return () => clearInterval(t);
  }, [gameId, session, meId, user?.id]);

  // Sign-out / account switch in another tab (#178): a session bound
  // to a signed-in account ends when that account goes away or
  // changes. Guest-to-signed-in is the in-room login flow and stays.
  useEffect(() => {
    if (authLoading || boundUserRef.current === undefined) return;
    const boundUser = boundUserRef.current;
    const currentUser = user?.id ?? null;
    if (boundUser === null) {
      if (currentUser) boundUserRef.current = currentUser;
      return;
    }
    if (currentUser === boundUser) return;
    tornDownRef.current = true;
    dropSession(gameId);
    clearGame(gameId);
    clearReentryCode(gameId);
    setSession(null);
    setMeId(null);
    setLocalState(null);
    void navigate({ to: "/" });
  }, [authLoading, user?.id, gameId, navigate]);

  // ===== Visibility / online recovery =====
  useEffect(() => {
    if (!session) return;
    const tryRecover = () => {
      if (!session.isConnected()) {
        session.reconnect();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") tryRecover();
    };
    window.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", tryRecover);
    window.addEventListener("online", tryRecover);
    window.addEventListener("focus", tryRecover);
    // Periodic safety net while page is foregrounded.
    const t = setInterval(tryRecover, 4000);
    return () => {
      window.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", tryRecover);
      window.removeEventListener("online", tryRecover);
      window.removeEventListener("focus", tryRecover);
      clearInterval(t);
    };
  }, [session]);

  // Determine if we're a spectator (never owned a seat in this room).
  // The host of a spectate-room keeps role "host" (they run the room)
  // but is flagged via bimyah_spec_ and spectates.
  const identity = loadIdentity(gameId);
  const isSpectator =
    identity?.role === "spectator" ||
    sessionStorage.getItem(`bimyah_spec_${gameId}`) === "1";

  // ===== Detect host closing the room (End Match) =====
  // On the host, the broadcast carrying `roomClosed: true` is queued on each
  // WebRTC data channel synchronously; destroying the peer immediately would
  // drop those queued messages before they actually flush, leaving joiners
  // stuck in the game. Give the host a short delay (and a couple of
  // rebroadcasts for resilience) so the close reaches everyone, then tear
  // down and navigate. Joiners react immediately on receipt.
  //
  // The teardown sequence is guarded by a ref so that the rebroadcast's own
  // setState (which re-fires this effect) does NOT reset the teardown timer
  // and trap the host on the game screen forever.
  const teardownStartedRef = useRef(false);
  useEffect(() => {
    if (!session || !state) return;
    if (!state.roomClosed) return;
    if (teardownStartedRef.current) return;
    teardownStartedRef.current = true;

    const teardown = () => {
      clearGame(gameId);
      clearReentryCode(gameId);
      try { session.destroy(); } catch { /* ignore */ }
      void navigate({ to: "/" });
    };
    if (session.isHost) {
      const rebroadcast = setInterval(() => {
        try {
          session.setState((s) => ({ ...s, roomClosed: true }));
        } catch {
          /* ignore */
        }
      }, 250);
      setTimeout(() => {
        clearInterval(rebroadcast);
        teardown();
      }, 1500);
      return;
    }
    teardown();
  }, [session, state, gameId, navigate]);

  // ===== Detect being removed from the game =====
  // Only a seat we have actually seen ourselves in can be "removed".
  // A fresh joiner mounts on a snapshot that predates their seat;
  // treating that as removal bounced them back to /join with their
  // reentry code cleared, where their own taken seat read as "Game
  // is full" (Ronya bug report 2026-12-20). If the seat never
  // appears at all, the join truly failed and we bounce after a
  // grace window instead of sitting in a room we are not in.
  const seenSeatedRef = useRef(false);
  const neverSeatedSinceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!session || !state || !meId) return;
    if (session.isHost) return;
    if (isSpectator) return;
    if (state.players.some((p) => p.id === meId)) {
      seenSeatedRef.current = true;
      neverSeatedSinceRef.current = null;
      return;
    }
    if (state.mode === "tournament") return;
    const bounce = () => {
      clearGame(gameId);
      clearReentryCode(gameId);
      session.destroy();
      void navigate({ to: "/join/$gameId", params: { gameId } });
    };
    if (seenSeatedRef.current) {
      bounce();
      return;
    }
    if (neverSeatedSinceRef.current === null) {
      neverSeatedSinceRef.current = Date.now();
    }
    const waitMs = 25000 - (Date.now() - neverSeatedSinceRef.current);
    if (waitMs <= 0) {
      bounce();
      return;
    }
    const t = setTimeout(bounce, waitMs);
    return () => clearTimeout(t);
  }, [session, state, meId, gameId, navigate, isSpectator]);

  // ===== Spectator leave: notify host on unmount =====
  useEffect(() => {
    if (!session || !isSpectator || !meId) return;
    return () => {
      try {
        session.sendIntent({ kind: "removeSpectator", spectatorId: meId });
      } catch {
        /* ignore */
      }
    };
  }, [session, isSpectator, meId]);

  const setState = useCallback(
    (mutator: (s: GameState) => GameState) => {
      session?.setState(mutator);
    },
    [session],
  );

  if (!state || !meId || !session) {
    return (
      <div className="flex h-[100dvh] items-center justify-center text-white/60">
        Connecting…
      </div>
    );
  }

  return (
    <GameTable
      state={state}
      setState={setState}
      sendIntent={session.sendIntent}
      serverAuthoritative={!!session.isRelay}
      chatMessages={chatMessages}
      onSendChat={session.sendChat}
      isHost={session.isHost}
      meId={meId}
      memberToken={session.memberToken}
      inviteUrl={session.code}
      spectator={isSpectator}
    />
  );
}
