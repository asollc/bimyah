import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { LiquidMetalButton, LiquidMetalLink } from "@/components/ui/liquid-metal-button";
import { useEffect, useRef, useState } from "react";
import { PowLogo } from "@/components/game/Visuals";
import { CardBack } from "@/components/game/Card";
import { HowToPlayButton } from "@/components/game/HowToPlay";
import { BplusIcon } from "@/components/BplusIcon";
import { isDiscordActivity } from "@/discord/detection";
import { BulletinBell } from "@/components/BulletinBell";
import { VersionDisplay } from "@/components/VersionDisplay";
import { DownloadAppButton } from "@/components/DownloadAppButton";
import foundingMemberCard from "@/assets/founding-member-card.webp";
import iconYoutube from "@/assets/icons3d/youtube.webp";
import iconDiscord from "@/assets/icons3d/discord.webp";
import iconTiktok from "@/assets/icons3d/tiktok.webp";
import iconFacebook from "@/assets/icons3d/facebook.webp";
import iconX from "@/assets/icons3d/x.webp";
import iconWhatsapp from "@/assets/icons3d/whatsapp.webp";
import iconTelegram from "@/assets/icons3d/telegram.webp";
import iconLinkedin from "@/assets/icons3d/linkedin.webp";
import iconReddit from "@/assets/icons3d/reddit.webp";
import iconGamepad from "@/assets/icons3d/gamepad.webp";
import iconUsers3d from "@/assets/icons3d/users.webp";
import iconGradcap from "@/assets/icons3d/gradcap.webp";
import iconTrophy3d from "@/assets/icons3d/trophy-gold-b.webp";
import iconStandard from "@/assets/icons3d/standard-bimyah.webp";
import iconBplus from "@/assets/icons3d/bplus.webp";
import tabletopMahogany from "@/assets/tabletop-mahogany.webp";
import tabletopGold from "@/assets/tabletop-gold.webp";
import iconBag from "@/assets/icons3d/bmart-tcgshop.webp";
import iconShare3d from "@/assets/icons3d/share.webp";
import iconLink from "@/assets/icons3d/link.webp";
import socialEmail from "@/assets/icons3d/mail.webp";
import { sfx } from "@/game/sfx";
import { Bot, Swords, LogIn } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { toast } from "sonner";
import { createInitialGame } from "@/game/engine";
import { hostGame } from "@/game/realtime";
import { registerSession } from "@/game/sessionStore";
import { saveIdentity } from "@/game/persistence";
import { saveReentryCode } from "@/game/reentry";
import { secureShortId } from "@/lib/secureId";

import { useAuth } from "@/auth/AuthProvider";
import { getGuestName } from "@/game/guest";
import { GuestNamePrompt } from "@/components/GuestNamePrompt";
import { getMyCosmetics } from "@/lib/rpc/cosmetics.functions";
import { getActiveCardSlotImages, applyDecorOverrides } from "@/game/cosmetics";
import { getMyEntitlement } from "@/lib/rpc/bplus.functions";
import { recordShareEvent } from "@/lib/rpc/admin.functions";
import { createPublicMatch } from "@/lib/rpc/publicMatches.functions";
import type { GameMode } from "@/game/types";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export const Route = createFileRoute("/")({
  head: () => {
    const title = "Bimyah! — A fast-paced card race with NO TURNS!";
    const description =
      "Bimyah! is a fast-paced card race with no turns. Play free online with friends, family, or bots. Easy to learn, impossible to put down.";
    const image = "https://playbimyah.com/images/bimyah-social.jpg";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:image", content: image },
        { property: "og:url", content: "https://playbimyah.com/" },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
        { name: "twitter:image", content: image },
      ],
      links: [
        { rel: "canonical", href: "https://playbimyah.com/" },
        {
          rel: "preload",
          as: "image",
          href: "/bimyah-logo-v2.webp",
          fetchpriority: "high",
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify({
            "@context": "https://schema.org",
            "@graph": [
              {
                "@type": "Organization",
                name: "Bimyah!",
                url: "https://playbimyah.com/",
                logo: "https://playbimyah.com/favicon-512.png",
              },
              {
                "@type": "WebSite",
                name: "Bimyah!",
                url: "https://playbimyah.com/",
              },
              {
                "@type": "SoftwareApplication",
                name: "Bimyah!",
                applicationCategory: "GameApplication",
                operatingSystem: "Web",
                url: "https://playbimyah.com/",
                description,
                offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
              },
            ],
          }),
        },
      ],
    };
  },
  component: HomePage,
  validateSearch: (s: Record<string, unknown> | undefined): { ref?: string; host?: string } => ({
    ...(typeof s?.ref === "string" ? { ref: s.ref } : {}),
    ...(s?.host === "1" || s?.host === 1 ? { host: "1" as const } : {}),
  }),
});

function HomePage() {
  const search = Route.useSearch();
  useEffect(() => {
    sfx.init();
  }, []);
  useEffect(() => {
    const ref = search.ref?.trim();
    if (!ref) return;
    // Only a signed-out visitor can become a recruit: storing the
    // referrer for a signed-in member would silently make the sender
    // their sponsor on next sign-in (audit L57).
    void import("@/integrations/supabase/client").then(async ({ supabase }) => {
      const { data } = await supabase.auth.getSession();
      if (data.session) return;
      try {
        // Timestamped so the claim can bind to an account created
        // after this visit and expire within a week; a signed-out
        // existing member must not silently gain a sponsor (audit
        // 2026-12-18 #66/#124).
        localStorage.setItem(
          "bimyah_referrer",
          JSON.stringify({ username: ref, at: Date.now() }),
        );
      } catch { /* ignore */ }
    });
    void import("@/lib/rpc/admin.functions").then(({ recordReferralVisit }) =>
      recordReferralVisit({ data: { username: ref } }).catch(() => {}),
    );
  }, [search.ref]);
  const [showSolo, setShowSolo] = useState(false);
  const [showHost, setShowHost] = useState(false);
  const [showTraining, setShowTraining] = useState(false);
  const creating = showHost || showSolo || showTraining;
  const [forcedMode, setForcedMode] = useState<GameMode | null>(null);
  const [hosting, setHosting] = useState(false);
  const [hostErr, setHostErr] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ run: () => void } | null>(null);
  const navigate = useNavigate();
  const { user, profile, loading: authLoading, isAdmin } = useAuth();
  const isAuthed = !!user;

  // Inside Discord, the Activity is just the regular site in an iframe.
  // Users sign in with email or play as guest; no Discord SDK required.
  // (Discord SDK auto-auth removed: handshake was unreliable.)

  // Allow either a signed-in user or a guest (with stored name) to proceed.
  // If neither, prompt for a guest display name first.
  // In Discord Activity: always prompt (iframe auth is unreliable, force guest flow).
  function requireIdentity(action: () => void) {
    if (!isDiscordActivity() && (isAuthed || getGuestName())) {
      action();
      return;
    }
    setPendingAction({ run: action });
  }

  // Sent here from the public matches page when no rooms are live
  // (Ronya 2026-11-03): open the Create Game flow so the visitor can
  // start a bot lobby instead of hitting a dead end.
  const hostParamOpenedRef = useRef(false);
  useEffect(() => {
    if (search.host !== "1" || hostParamOpenedRef.current || authLoading) return;
    hostParamOpenedRef.current = true;
    requireIdentity(() => { setForcedMode(null); setShowHost(true); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.host, authLoading]);


  async function hostMultiplayer(rawName: string, mode: GameMode, pointLimit: number | null, maxSeats: number, isPublic: boolean, spectate = false) {
    setHosting(true);
    setHostErr(null);
    try {
      // 5-8 seat rooms are a Bimyah!+ perk: re-check entitlement
      // against the server at room creation for private rooms too,
      // not only in the seat picker UI and public listing (audit
      // 2026-12-18 #125). Private rooms are peer-to-peer with no
      // server room record, so a modified client can still bypass
      // this; closing that needs a server-gated room creation call.
      if (maxSeats > 4) {
        const ent = await getMyEntitlement().catch(() => null);
        if (!ent?.is_plus) {
          throw new Error("Rooms with 5 to 8 seats need Bimyah!+.");
        }
      }
      const myName = (rawName || "").trim().slice(0, 14) || "Host";
      try {
        localStorage.setItem("bimyah_last_name", myName);
      } catch {
        /* ignore */
      }
      const hostId = `host_${secureShortId(8)}`;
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
        /* not signed in or no cosmetics */
      }
      cosmetics = applyDecorOverrides(user?.id ?? null, cosmetics);
      const cardBackUrls = getActiveCardSlotImages(user?.id ?? null, cosmetics.cardBackUrl, {
        urls: cosmetics.ownedCardBackUrls,
        foundingCarder: cosmetics.foundingCarder,
      });
      const initial = createInitialGame(
        "temp",
        spectate
          ? []
          : [
              {
                id: hostId,
                name: myName,
                isBot: false,
                accountId: user?.id ?? null,
                ...cosmetics,
                cardBackUrls,
              },
            ],
        { mode, pointLimit, maxSeats },
      );
      if (spectate) {
        // Spectating host: not dealt in (their cards would lock the game
        // if they idle), but they stay the room's hostId so they keep
        // lobby controls (add bots, start, rematch).
        initial.hostId = hostId;
      }
      const session = await hostGame(initial, hostId);
      const hostPlayer = session.getState()?.players.find((p) => p.id === hostId);
      if (hostPlayer?.reentryCode) {
        saveReentryCode(session.code, hostPlayer.reentryCode, session.roomInstanceId ?? null);
      }
      if (hostPlayer) {
        const { saveSeatClaim } = await import("@/game/reentry");
        saveSeatClaim(session.code, {
          seat: hostPlayer.seat ?? 1,
          playerId: hostId,
        });
      }
      const { saveLastRoom } = await import("@/game/reentry");
      saveLastRoom(session.code);
      registerSession(session);
      sessionStorage.setItem(`bimyah_me_${session.code}`, hostId);
      sessionStorage.setItem(`bimyah_name_${session.code}`, myName);
      saveIdentity(session.code, {
        meId: hostId,
        name: myName,
        role: "host",
        accountId: user?.id ?? null,
        instanceId: session.roomInstanceId ?? null,
      });
      if (spectate) {
        sessionStorage.setItem(`bimyah_spec_${session.code}`, "1");
        session.sendIntent({
          kind: "addSpectator",
          spectator: { id: hostId, name: myName },
        });
      }
      if (isPublic && isAuthed) {
        try {
          await createPublicMatch({
            data: {
              game_id: session.code,
              host_name: myName,
              mode,
              max_seats: maxSeats,
              seats_taken: spectate ? 0 : 1,
              member_token: session.memberToken,
            },
          });
          sessionStorage.setItem(`bimyah_public_${session.code}`, "1");
        } catch {
          /* non-fatal */
        }
      }
      void navigate({ to: "/game/$gameId", params: { gameId: session.code } });
    } catch (e) {
      console.error(e);
      const msg = e instanceof Error ? e.message : String(e);
      setHostErr(`Could not start host session: ${msg}`);
      setHosting(false);
    }
  }

  const initial = (profile?.display_name ?? user?.email ?? "?").slice(0, 1).toUpperCase();
  // isAdmin is the server role check from AuthProvider; no admin
  // identity is hardcoded in the client bundle (audit #114).

  return (
    <div className="relative flex min-h-[100dvh] w-full flex-col items-center px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-2 lg:min-h-[100dvh] lg:pt-3 lg:pb-3">
      <FloatingCards />

      <div className="relative z-10 flex w-full items-start justify-between lg:grid lg:grid-cols-[1fr_auto_1fr] lg:items-center lg:gap-0">
        <div className="flex items-start gap-2 lg:justify-self-end lg:pr-3">
          <div className="flex flex-col items-center gap-1.5">
          {authLoading ? (
            <div className="h-9 w-9" />
          ) : isAuthed ? (
            <Link
              to="/profile"
              aria-label="Open profile"
              className="btn-black-border flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-[var(--mint)]/20 font-display text-sm font-black text-white transition hover:scale-105"
            >
              {profile?.avatar_url ? (
                <img
                  src={profile.avatar_url}
                  alt=""
                  draggable={false}
                  className="h-full w-full object-cover"
                />
              ) : (
                initial
              )}
            </Link>
          ) : (
            <Link
              to="/auth"
              aria-label="Sign in"
              className="btn-header-red btn-black-border flex h-9 items-center gap-1 rounded-full px-3 font-display text-[10px] font-black uppercase tracking-widest text-white transition hover:scale-105"
            >
              <LogIn className="h-3 w-3" /> Sign In
            </Link>
          )}
          {!isDiscordActivity() && (
          <Link
            to="/bmart"
            aria-label="Shop Bmart"
            className="relative flex items-center justify-center transition hover:scale-105"
          >
            <img src={iconBag} alt="" className="h-14 w-14 object-contain" draggable={false} />
          </Link>
          )}

          </div>
          <SharePopover userId={user?.id ?? null} displayName={profile?.display_name ?? null} />
          <BulletinBell key={user?.id ?? "anon"} userId={user?.id ?? null} />

        </div>

        {/* PC only: invisible spacer the exact width of the logo box, so the
            header clusters land just outside the logo's left/right edges. */}
        <div aria-hidden className="hidden lg:block lg:w-[269px]" />

        <div className="flex flex-col items-end gap-2 lg:justify-self-start lg:pl-3">
          <div className="flex items-center gap-2">
            {isAdmin && (
              <Link
                to="/admin"
                aria-label="Admin"
                className="btn-black-border btn-header-red flex h-9 items-center gap-1 rounded-full px-3 font-display text-[10px] font-black uppercase tracking-widest text-white transition hover:scale-105"
              >
                Admin
              </Link>
            )}
            <HowToPlayButton variant="lime" />
          </div>
          <DownloadAppButton />
        </div>
      </div>

      <div className="relative z-10 mt-0 flex flex-col items-center gap-2 sm:gap-3 lg:-mt-[90px] lg:gap-2">
        {/* Mobile (Ronya 2026-11-02): the logo rides up so the top point
            of the starburst sits level with the bottom of the Bmart icon
            (-105px measured against the header geometry). The Beta tag is
            positioned from this wrapper, so it keeps its distance from
            the logo, and the flow below rises by the same amount. Desktop
            keeps the original -48px. */}
        <div className="pointer-events-none relative mt-[-105px] mb-[-51px] lg:mt-[-48px]">
          <PowLogo size={269} logoSrc="/bimyah-logo-v2.webp" />
          <span
            aria-label="beta"
            className="absolute rotate-[-8deg] text-2xl sm:text-3xl font-black uppercase tracking-wider"
            style={{
              top: "72%",
              right: "-1rem",
              fontFamily: "'Arial Black', 'Helvetica', sans-serif",
              color: "#fde047",
              textShadow: "0 0 6px rgba(253,224,71,0.6), 1px 1px 0 rgba(0,0,0,0.4)",
            }}
          >
            beta
          </span>
        </div>
        {!creating && (
          <div
            className="text-3d-yellow font-display text-center text-xs font-black uppercase leading-tight sm:text-sm md:text-base"
            style={{ letterSpacing: "0.08em" }}
          >
            A Fast-Paced Card Race
            <br />
            With No Turns!
          </div>
        )}
        {!creating && !isAuthed && !authLoading && (
          <div className="animate-arcade-flash font-display text-center text-sm sm:text-base font-black uppercase tracking-[0.18em] text-white" style={{ textShadow: "0 0 8px rgba(255,255,255,0.6), 0 0 16px rgba(251,191,36,0.7), 0 2px 0 #000" }}>
            Play as guest or <Link to="/auth" className="text-[var(--gold)] underline decoration-2 underline-offset-2">sign up free</Link>
          </div>
        )}
      </div>

      <div className={`relative z-10 flex w-full max-w-xs flex-col gap-2 sm:gap-3 lg:max-w-2xl ${creating ? "mt-2 lg:mt-2" : "mt-3 lg:mt-3"}`}>
        {!showSolo && !showHost && !showTraining && (
          <>
            {/* Desktop (web) only: the four main buttons run 2x2 so the
                whole home screen fits without scrolling. Below lg the
                wrapper is the same single column as always. */}
            <div className="flex flex-col gap-[6px] sm:gap-3 lg:grid lg:grid-cols-2 lg:gap-3">
            <LiquidMetalButton
              onClick={() => requireIdentity(() => { setForcedMode(null); setShowHost(true); })}
              disabled={hosting}
              className="btn-3d btn-3d-lime lm-content-wide relative w-full text-base disabled:opacity-60"
            >
              <img src={iconGamepad} alt="" className="absolute left-3 top-1/2 h-7 w-7 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight">
                <span>Create Game</span>
                <span className="text-[10px] font-normal opacity-80 normal-case">
                  Play with bots, humans, or both
                </span>
              </span>
            </LiquidMetalButton>
            <LiquidMetalButton
              onClick={() => requireIdentity(() => void navigate({ to: "/public" }))}
              className="btn-3d btn-3d-blue lm-content-wide relative w-full text-base"
            >
              <img src={iconUsers3d} alt="" className="absolute left-3 top-1/2 h-7 w-7 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight">
                <span>Join Game</span>
                <span className="text-[10px] font-normal opacity-80 normal-case">
                  or rejoin a game
                </span>
              </span>
            </LiquidMetalButton>
            <LiquidMetalButton
              onClick={() => requireIdentity(() => setShowTraining(true))}
              disabled={hosting}
              className="btn-3d btn-3d-mint lm-content-wide relative w-full text-base disabled:opacity-60"
            >
              <img src={iconGradcap} alt="" className="absolute left-3 top-1/2 h-7 w-7 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight">
                <span>Training</span>
                <span className="text-[10px] font-normal opacity-80 normal-case">
                  Practice with full card view
                </span>
              </span>
            </LiquidMetalButton>
            <LiquidMetalLink
              to="/plus"
              className="btn-3d btn-3d-gold lm-content-wide relative w-full text-base"
            >
              <img src={iconBplus} alt="" className="absolute left-3 top-1/2 -mt-1 h-8 w-8 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight pl-10">
                <span>Upgrade to BIMYAH!+</span>
                <span className="text-[9px] font-normal opacity-80 normal-case whitespace-nowrap">
                  Support with $5 one-time to unlock bonus perks
                </span>
              </span>
            </LiquidMetalLink>
            </div>
            {hostErr && (
              <div className="text-center text-xs text-[var(--player-red)]">{hostErr}</div>
            )}
            <SocialIcons />
          </>
        )}


        {showSolo && (
          <SoloFlow
            onCancel={() => setShowSolo(false)}
            profileName={profile?.display_name ?? null}
            userEmail={user?.email ?? null}
          />
        )}
        {showHost && (
          <HostFlow
            hosting={hosting}
            error={hostErr}
            forcedMode={forcedMode}
            profileName={profile?.display_name ?? null}
            userEmail={user?.email ?? null}
            canHostPublic={isAuthed}
            onCancel={() => {
              setShowHost(false);
              setHostErr(null);
              setForcedMode(null);
            }}
            onStart={(name, mode, limit, seats, isPublic, spectate) => {
              void hostMultiplayer(name, mode, limit, seats, isPublic, spectate);
            }}
          />
        )}
        {showTraining && (
          <div className="flex flex-col gap-2 sm:gap-3">
            <div className="text-center font-display text-sm font-black uppercase tracking-[0.18em] text-white">
              Training
            </div>
            <LiquidMetalButton
              onClick={() => {
                setShowTraining(false);
                setForcedMode("training");
                setShowHost(true);
              }}
              disabled={hosting}
              className="btn-3d btn-3d-mint lm-content-wide relative w-full text-base disabled:opacity-60"
            >
              <img src={iconGradcap} alt="" className="absolute left-3 top-1/2 h-7 w-7 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight">
                <span>Practice Training</span>
                <span className="text-[10px] font-normal opacity-80 normal-case">
                  Practice with full card view
                </span>
              </span>
            </LiquidMetalButton>
            <LiquidMetalButton
              onClick={() => void navigate({ to: "/tutorial" })}
              className="btn-3d btn-3d-gold lm-content-wide relative w-full text-base"
            >
              <img src={iconGradcap} alt="" className="absolute left-3 top-1/2 h-7 w-7 -translate-y-1/2 object-contain" draggable={false} />
              <span className="flex flex-col items-center leading-tight">
                <span>Guided Tutorial</span>
                <span className="text-[10px] font-normal opacity-80 normal-case">
                  Step by step guided tour
                </span>
              </span>
            </LiquidMetalButton>
            <button
              onClick={() => setShowTraining(false)}
              className="mt-1 text-center text-xs font-semibold uppercase tracking-widest text-white/60 hover:text-white"
            >
              Cancel
            </button>
          </div>
        )}
      </div>

      {/* Version number lives here and nowhere else (Ronya 2026-11-03):
          home page only, not the shop, game screens, or anywhere else.
          In flow in the footer row so it never sits behind the social
          icon row on phone portrait (2026-12-24). */}
      {!showHost && !showSolo && !showTraining ? (
      <footer className="relative z-[100] mt-1 flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-0 text-xs text-white/50 lg:mt-4 lg:pb-1">
        <Link to="/terms" className="hover:text-white hover:underline">
          Terms of Service
        </Link>
        <span aria-hidden="true">•</span>
        <Link to="/privacy" className="hover:text-white hover:underline">
          Privacy Policy
        </Link>
        <span aria-hidden="true">•</span>
        <VersionDisplay />
      </footer>
      ) : (
        <VersionDisplay />
      )}

      {pendingAction && (
        <GuestNamePrompt
          onCancel={() => setPendingAction(null)}
          onSubmit={() => {
            const a = pendingAction.run;
            setPendingAction(null);
            a();
          }}
        />
      )}
    </div>
  );
}

const SOCIAL_LINKS = [
  { src: iconYoutube, alt: "YouTube", href: "https://www.youtube.com/@playbimyah?sub_confirmation=1" },
  { src: iconDiscord, alt: "Discord", href: "https://discord.gg/5xs5pWFrxp" },
  { src: iconTiktok, alt: "TikTok", href: "https://www.tiktok.com/@playbimyah" },
  { src: iconFacebook, alt: "Facebook", href: "https://www.facebook.com/share/1EeyG6PVAp/" },
  { src: socialEmail, alt: "Email", href: "mailto:info@playbimyah.com" },
];

function SocialIcons() {
  return (
    <div className="relative z-[100] mt-1 flex w-full items-center justify-center gap-3 lg:mt-1">
      {SOCIAL_LINKS.map((s) => (
        <a
          key={s.alt}
          href={s.href}
          target={s.href.startsWith("mailto:") ? undefined : "_blank"}
          rel={s.href.startsWith("mailto:") ? undefined : "noopener noreferrer"}
          aria-label={s.alt}
          className="transition-transform hover:scale-110 active:scale-95"
        >
          <img
            src={s.src}
            alt={s.alt}
            className="h-9 w-9 object-contain drop-shadow-[0_2px_6px_rgba(0,0,0,0.4)] sm:h-11 sm:w-11"
            draggable={false}
          />
        </a>
      ))}
    </div>
  );
}

const SHARE_TEXT = "I found a fun fast-paced card game called Bimyah! You should try it.";
const SHARE_URL = "https://playbimyah.com";
const SHARE_IMAGE = "https://playbimyah.com/images/bimyah-social.jpg";

type ShareTarget = {
  key: string;
  label: string;
  iconSrc: string;
  build?: () => string;
  onClick?: () => void | Promise<void>;
};

function SharePopover({
  userId,
  displayName,
}: {
  userId: string | null;
  displayName: string | null;
}) {
  const [open, setOpen] = useState(false);
  // Every share carries the sharer's own referral link automatically
  // (Ronya 2026-10-25), in the same ?ref=<display name> format the
  // profile page shows and the landing page captures for attribution.
  // Signed-out visitors fall back to the plain site URL.
  const shareUrl = displayName
    ? `https://playbimyah.com/?ref=${encodeURIComponent(displayName)}`
    : SHARE_URL;

  function track(method: string) {
    void recordShareEvent({
      data: {
        method: method === "clipboard" ? "clipboard" : "web_share",
        source: `home:${method}`,
        user_id: userId,
      },
    }).catch(() => {});
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(`${SHARE_TEXT} ${shareUrl}`);
      toast.success("Link copied! Paste it into Instagram, TikTok, or anywhere.");
      track("clipboard");
    } catch {
      toast.error("Couldn't copy link");
    }
    setOpen(false);
  }

  function openIntent(url: string, key: string) {
    window.open(url, "_blank", "noopener,noreferrer");
    track(key);
    setOpen(false);
  }

  const encodedText = encodeURIComponent(SHARE_TEXT);
  const encodedUrl = encodeURIComponent(shareUrl);
  const encodedTextWithUrl = encodeURIComponent(`${SHARE_TEXT} ${shareUrl}`);

  const targets: ShareTarget[] = [
    {
      key: "twitter",
      label: "X / Twitter",
      iconSrc: iconX,
      build: () => `https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}`,
    },
    {
      key: "facebook",
      label: "Facebook",
      iconSrc: iconFacebook,
      build: () => `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}&quote=${encodedText}`,
    },
    {
      key: "whatsapp",
      label: "WhatsApp",
      iconSrc: iconWhatsapp,
      build: () => `https://api.whatsapp.com/send?text=${encodedTextWithUrl}`,
    },
    {
      key: "telegram",
      label: "Telegram",
      iconSrc: iconTelegram,
      build: () => `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`,
    },
    {
      key: "linkedin",
      label: "LinkedIn",
      iconSrc: iconLinkedin,
      build: () => `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
    },
    {
      key: "reddit",
      label: "Reddit",
      iconSrc: iconReddit,
      build: () =>
        `https://www.reddit.com/submit?url=${encodedUrl}&title=${encodeURIComponent("Bimyah! — a fast-paced no-turns card game")}`,
    },
    {
      key: "email",
      label: "Email",
      iconSrc: socialEmail,
      build: () =>
        `mailto:?subject=${encodeURIComponent("You should try Bimyah!")}&body=${encodedTextWithUrl}`,
    },
    {
      key: "copy",
      label: "Copy link",
      iconSrc: iconLink,
      onClick: handleCopy,
    },
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Share Bimyah!"
          className="flex items-center justify-center transition hover:scale-105"
        >
          <img src={iconShare3d} alt="" className="h-10 w-10 object-contain" draggable={false} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-72 border-[var(--mint)]/30 bg-black/95 p-3 text-white"
      >
        <div className="mb-3 overflow-hidden rounded-lg border border-[var(--mint)]/20 bg-black/60">
          <img
            src={SHARE_IMAGE}
            alt="Bimyah! card game preview"
            loading="lazy"
            className="aspect-[1.91/1] w-full object-cover"
          />
          <div className="px-2 py-1.5">
            <div className="text-[9px] uppercase tracking-widest text-white/50">
              playbimyah.com
            </div>
            <div className="truncate text-[11px] font-medium text-white/90">
              {SHARE_TEXT}
            </div>
          </div>
        </div>
        <div className="mb-2 font-display text-[10px] font-black uppercase tracking-widest text-[var(--gold)]">
          Share Bimyah!
        </div>
        <div className="grid grid-cols-4 gap-2">
          {targets.map((t) => {
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => {
                  if (t.onClick) void t.onClick();
                  else if (t.build) openIntent(t.build(), t.key);
                }}
                aria-label={`Share to ${t.label}`}
                title={t.label}
                className="flex flex-col items-center gap-1 rounded-lg p-2 transition hover:bg-white/10"
              >
                <img src={t.iconSrc} alt="" className="h-8 w-8 object-contain" draggable={false} />
                <span className="text-[9px] leading-tight text-white/80">{t.label}</span>
              </button>
            );
          })}
        </div>
        <p className="mt-3 text-[10px] leading-snug text-white/50">
          Tap a platform to open a pre-filled post. For Instagram, TikTok, or Snapchat use Copy link.
        </p>
      </PopoverContent>
    </Popover>
  );
}

function FloatingCards() {
  const cards = [
    { top: "8%", left: "6%", size: 38, rot: -14, dx: 12, dy: -10, dur: 9 },
    { top: "18%", left: "82%", size: 44, rot: 18, dx: -14, dy: 12, dur: 11, imageUrl: foundingMemberCard },
    { top: "42%", left: "3%", size: 34, rot: 8, dx: 10, dy: 14, dur: 10 },
    { top: "55%", left: "90%", size: 40, rot: -22, dx: -10, dy: -12, dur: 12 },
    { top: "72%", left: "10%", size: 36, rot: 14, dx: 14, dy: -8, dur: 9.5 },
    { top: "80%", left: "78%", size: 42, rot: -10, dx: -12, dy: 10, dur: 10.5 },
    { top: "92%", left: "4%", size: 32, rot: 20, dx: 10, dy: -10, dur: 11 },
    { top: "92%", left: "88%", size: 34, rot: -18, dx: -10, dy: -8, dur: 10 },
    { top: "30%", left: "94%", size: 30, rot: 12, dx: -8, dy: 10, dur: 12.5 },
  ];
  return (
    <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden opacity-80">
      {cards.map((c, i) => (
        <div
          key={i}
          className="animate-float-card absolute"
          style={
            {
              top: c.top,
              left: c.left,
              "--rot": `${c.rot}deg`,
              "--dx": `${c.dx}px`,
              "--dy": `${c.dy}px`,
              "--dur": `${c.dur}s`,
              animationDelay: `${i * 0.4}s`,
            } as React.CSSProperties
          }
        >
          <CardBack width={c.size} imageUrl={c.imageUrl} />
        </div>
      ))}
    </div>
  );
}

/* ============================ Shared step UIs ============================ */

function ModeStep({
  onPick,
  onCancel,
}: {
  onPick: (mode: GameMode) => void;
  onCancel: () => void;
}) {
  return (
    <>
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Choose mode
      </div>
      <LiquidMetalButton onClick={() => onPick("standard")} className="btn-3d btn-3d-mint w-full text-sm">
        <img src={iconStandard} alt="" className="mr-2 h-5 w-5 object-contain" draggable={false} /> Standard
      </LiquidMetalButton>
      <LiquidMetalButton onClick={() => onPick("tournament")} className="btn-3d btn-3d-gold w-full text-sm">
        <img src={iconTrophy3d} alt="" className="mr-2 h-5 w-5 object-contain" draggable={false} /> Tournament
      </LiquidMetalButton>
      <button onClick={onCancel} className="mt-8 text-xs text-white/50">Cancel</button>
    </>
  );
}

function NameStep({
  initial,
  accent,
  ctaLabel,
  ctaClass,
  onSubmit,
  onCancel,
  busy,
}: {
  initial: string;
  accent: "mint" | "gold";
  ctaLabel: string;
  ctaClass: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const [name, setName] = useState(initial);
  const trimmed = name.trim();
  const canGo = trimmed.length >= 1 && !busy;
  const borderClr = accent === "gold" ? "var(--gold)" : "var(--mint)";
  return (
    <>
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Your name
      </div>
      <input
        autoFocus
        value={name}
        maxLength={14}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && canGo) onSubmit(trimmed);
        }}
        placeholder="Enter your name"
        className="rounded-lg border bg-black/40 px-4 py-3 text-center font-display text-xl tracking-wider text-white placeholder:text-white/30"
        style={{ borderColor: `${borderClr}80` }}
      />
      <LiquidMetalButton
        onClick={() => onSubmit(trimmed)}
        disabled={!canGo}
        className={`btn-3d ${ctaClass} w-full text-sm disabled:opacity-40`}
      >
        {busy ? "Starting…" : ctaLabel}
      </LiquidMetalButton>
      <button onClick={onCancel} className="mt-8 text-xs text-white/50">Cancel</button>
    </>
  );
}

function PointLimitStep({
  initial,
  onSubmit,
  onCancel,
  ctaClass,
  ctaLabel,
  busy,
}: {
  initial: string;
  onSubmit: (limit: number) => void;
  onCancel: () => void;
  ctaClass: string;
  ctaLabel: string;
  busy?: boolean;
}) {
  const [val, setVal] = useState(initial);
  const num = parseInt(val, 10);
  const valid = Number.isFinite(num) && num >= 1 && num <= 1000 && !busy;
  return (
    <>
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Point limit
      </div>
      <input
        autoFocus
        inputMode="numeric"
        value={val}
        onChange={(e) => setVal(e.target.value.replace(/\D/g, "").slice(0, 4))}
        onKeyDown={(e) => {
          if (e.key === "Enter" && valid) onSubmit(num);
        }}
        placeholder="e.g. 100"
        className="rounded-lg border border-[var(--gold)]/50 bg-black/40 px-4 py-3 text-center font-display text-2xl tracking-wider text-white placeholder:text-white/30"
      />
      <div className="text-center text-[10px] text-white/50">1 – 1000 points</div>
      <LiquidMetalButton
        onClick={() => onSubmit(num)}
        disabled={!valid}
        className={`btn-3d ${ctaClass} w-full text-sm disabled:opacity-40`}
      >
        {busy ? "Starting…" : ctaLabel}
      </LiquidMetalButton>
      <button onClick={onCancel} className="mt-8 text-xs text-white/50">Cancel</button>
    </>
  );
}

/* ============================ Solo flow ============================ */

type SoloStep = "mode" | "points" | "bots";

function deriveDisplayName(
  profileName: string | null,
  userEmail: string | null,
  fallback: string,
): string {
  const fromProfile = (profileName ?? "").trim();
  if (fromProfile) return fromProfile.slice(0, 14);
  const fromEmail = (userEmail ?? "").split("@")[0]?.trim() ?? "";
  if (fromEmail) return fromEmail.slice(0, 14);
  try {
    const stored = localStorage.getItem("bimyah_last_name")?.trim();
    if (stored) return stored.slice(0, 14);
  } catch {
    /* ignore */
  }
  return fallback;
}

function SoloFlow({
  onCancel,
  profileName,
  userEmail,
}: {
  onCancel: () => void;
  profileName: string | null;
  userEmail: string | null;
}) {
  const navigate = useNavigate();
  const [step, setStep] = useState<SoloStep>("mode");
  const [mode, setMode] = useState<GameMode>("standard");
  const [pointLimit, setPointLimit] = useState<number | null>(null);
  const [isPlus, setIsPlus] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const ent = await getMyEntitlement();
        if (!cancelled) setIsPlus(!!ent?.is_plus);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function start(botCount: number) {
    // Same Bimyah!+ seat gate as hosting, re-checked against the
    // server at start instead of trusting picker state (#125).
    // Solo is purely local, so a modified client can still bypass
    // it; that residual is a product call, noted in the audit.
    if (botCount >= 4) {
      const ent = await getMyEntitlement().catch(() => null);
      if (!ent?.is_plus) return;
    }
    const myId = "me";
    const finalName = deriveDisplayName(profileName, userEmail, "You");
    try {
      localStorage.setItem("bimyah_last_name", finalName);
    } catch {
      /* ignore */
    }
    const players = [
      { id: myId, name: finalName, isBot: false },
      ...Array.from({ length: botCount }, (_, i) => ({
        id: `bot_${i}`,
        name: `Bot ${i + 1}`,
        isBot: true,
      })),
    ];
    sessionStorage.setItem(
      "bimyah_solo_setup",
      JSON.stringify({ players, mode, pointLimit }),
    );
    void navigate({ to: "/solo" });
  }

  if (step === "mode") {
    return (
      <ModeStep
        onPick={(m) => {
          setMode(m);
          setStep(m === "tournament" ? "points" : "bots");
        }}
        onCancel={onCancel}
      />
    );
  }
  if (step === "points") {
    return (
      <PointLimitStep
        initial=""
        ctaLabel="Next"
        ctaClass="btn-3d-gold"
        onSubmit={(n) => {
          setPointLimit(n);
          setStep("bots");
        }}
        onCancel={onCancel}
      />
    );
  }
  // bots
  const freeOptions: Array<{ count: number; label: string }> = [
    { count: 1, label: "1 Bot (2P)" },
    { count: 2, label: "2 Bots (3P)" },
    { count: 3, label: "3 Bots (4P)" },
  ];
  const plusOptions: Array<{ count: number; label: string }> = [
    { count: 4, label: "4 Bots (5P)" },
    { count: 5, label: "5 Bots (6P)" },
    { count: 6, label: "6 Bots (7P)" },
    { count: 7, label: "7 Bots (8P)" },
  ];
  return (
    <>
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Choose opponents
      </div>
      {freeOptions.map((o) => (
        <LiquidMetalButton
          key={o.count}
          onClick={() => void start(o.count)}
          className="btn-3d btn-3d-mint w-full text-sm"
        >
          {o.label}
        </LiquidMetalButton>
      ))}
      {/* B+ section hidden in Discord Activity (Ronya 2026-10-15: no B+ in Discord) */}
      {!isDiscordActivity() && (
        <>
          <div className="mt-1 flex items-center gap-2 text-[10px] uppercase tracking-widest text-[var(--gold)]/80">
            <span className="h-px flex-1 bg-[var(--gold)]/30" />
            <BplusIcon size={16} />
            Bimyah!+
            <span className="h-px flex-1 bg-[var(--gold)]/30" />
          </div>
          {plusOptions.map((o) =>
            isPlus ? (
              <LiquidMetalButton
                key={o.count}
                onClick={() => void start(o.count)}
                className="btn-3d btn-3d-gold w-full text-sm"
              >
                {o.label}
              </LiquidMetalButton>
            ) : (
              <LiquidMetalLink
                key={o.count}
                to="/plus"
                className="btn-3d btn-3d-dark w-full text-sm opacity-80"
              >
                🔒 {o.label}
              </LiquidMetalLink>
            ),
          )}
        </>
      )}
      <button onClick={onCancel} className="mt-8 text-xs text-white/50">Cancel</button>
    </>
  );
}

/* ============================ Host flow ============================ */

type HostStep = "mode" | "points" | "seats";

function HostFlow({
  hosting,
  error,
  onCancel,
  onStart,
  profileName,
  userEmail,
  forcedMode,
  canHostPublic = true,
}: {
  hosting: boolean;
  error: string | null;
  onCancel: () => void;
  onStart: (
    name: string,
    mode: GameMode,
    pointLimit: number | null,
    maxSeats: number,
    isPublic: boolean,
    spectate: boolean,
  ) => void;
  profileName: string | null;
  userEmail: string | null;
  forcedMode?: GameMode | null;
  canHostPublic?: boolean;
}) {
  const [step, setStep] = useState<HostStep>(forcedMode ? "seats" : "mode");
  const [mode, setMode] = useState<GameMode>(forcedMode ?? "standard");
  const name = deriveDisplayName(profileName, userEmail, "Host");
  const [pointLimit, setPointLimit] = useState<number | null>(null);
  const [spectate, setSpectate] = useState(false);
  const [isPlus, setIsPlus] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const ent = await getMyEntitlement();
        if (!cancelled) setIsPlus(!!ent?.is_plus);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (step === "mode") {
    return (
      <ModeStep
        onPick={(m) => {
          setMode(m);
          setStep(m === "tournament" ? "points" : "seats");
        }}
        onCancel={onCancel}
      />
    );
  }
  if (step === "points") {
    return (
      <>
        <PointLimitStep
          initial=""
          ctaLabel="Next"
          ctaClass="btn-3d-gold"
          busy={false}
          onSubmit={(limit) => {
            setPointLimit(limit);
            setStep("seats");
          }}
          onCancel={onCancel}
        />
        {error && (
          <div className="text-center text-xs text-[var(--player-red)]">{error}</div>
        )}
      </>
    );
  }
  // seats — host picks additional seats (2-7), total players = additional + 1
  return (
    <SeatsStep
      isPlus={isPlus}
      hosting={hosting}
      error={error}
      spectate={spectate}
      onSpectateChange={setSpectate}
      allowPublic={mode !== "training" && canHostPublic}
      onCancel={onCancel}
      onStart={(additional, isPublic, spec) => onStart(name, mode, pointLimit, additional + 1, isPublic, spec)}
    />
  );
}

/* From Uiverse.io by FColombati - https://uiverse.io/FColombati/spotty-snake-82
   MIT License, Copyright (c) FColombati (Francesco Colombati)
   Adapted as a radio toggle: the selected option stays pressed in.
   Styles live in styles.css under the press-btn prefix. */
function PressChoice({
  name,
  label,
  checked,
  onSelect,
}: {
  name: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <label className={`press-btn${checked ? " press-btn-pressed" : ""}`}>
      <input
        type="radio"
        name={name}
        className="sr-only"
        checked={checked}
        onChange={onSelect}
      />
      <span className="press-btn-outer">
        <span className="press-btn-inner">
          <span>{label}</span>
        </span>
      </span>
    </label>
  );
}

function SeatsStep({
  isPlus,
  hosting,
  error,
  spectate,
  onSpectateChange,
  allowPublic,
  onCancel,
  onStart,
}: {
  isPlus: boolean;
  hosting: boolean;
  error: string | null;
  spectate: boolean;
  onSpectateChange: (v: boolean) => void;
  allowPublic: boolean;
  onCancel: () => void;
  onStart: (additionalSeats: number, isPublic: boolean, spectate: boolean) => void;
}) {
  const navigate = useNavigate();
  const [additional, setAdditional] = useState<number>(1);
  const [isPublic, setIsPublic] = useState<boolean>(true);
  const isPlusTier = additional >= 4; // 4 additional = 5 players total
  const locked = isPlusTier && !isPlus;
  const totalPlayers = additional + 1;
  return (
    <>
      {allowPublic && (
        <>
          <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
            Visibility
          </div>
          <div className="grid grid-cols-2 gap-3">
            <PressChoice
              name="visibility"
              label="Public"
              checked={isPublic}
              onSelect={() => setIsPublic(true)}
            />
            <PressChoice
              name="visibility"
              label="Private"
              checked={!isPublic}
              onSelect={() => setIsPublic(false)}
            />
          </div>
        </>
      )}
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Your seat
      </div>
      <div className="grid grid-cols-2 gap-3">
        <PressChoice
          name="your-seat"
          label="Play"
          checked={!spectate}
          onSelect={() => onSpectateChange(false)}
        />
        <PressChoice
          name="your-seat"
          label="Spectate"
          checked={spectate}
          onSelect={() => onSpectateChange(true)}
        />
      </div>
      {spectate && (
        <div className="text-center text-[10px] uppercase tracking-widest text-white/50">
          You won't be dealt in. Add at least 2 players or bots, then start the match from the lobby.
        </div>
      )}
      <div className="text-center font-display text-xs uppercase tracking-widest text-white/60">
        Number of Seats
      </div>
      <div className="flex justify-center pt-2" role="radiogroup" aria-label="Number of seats">
        {[2, 3, 4, 5, 6, 7, 8].map((players) => {
          const plus = players >= 5;
          const selected = totalPlayers === players;
          return (
            <button
              key={players}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={plus ? `${players} players, Bimyah!+` : `${players} players`}
              onClick={() => setAdditional(players - 1)}
              className={`picker-card font-display${selected ? " picker-card-selected" : ""}`}
            >
              <span
                className="corner corner-tl"
                style={{ color: plus ? "#dc2626" : "#0a0a0a" }}
              >
                {players}
              </span>
              <span className="table">
                <img
                  className="top"
                  src={plus ? tabletopGold : tabletopMahogany}
                  alt=""
                  aria-hidden
                  draggable={false}
                />
                <img
                  className="art"
                  src={plus ? iconBplus : "/bimyah-logo-v2.webp"}
                  alt=""
                  aria-hidden
                  draggable={false}
                  style={
                    plus
                      ? { width: "58%", height: "58%" }
                      : { width: "70%", height: "70%" }
                  }
                />
              </span>
              <span
                className="corner corner-br"
                style={{ color: plus ? "#dc2626" : "#0a0a0a" }}
              >
                {players}
              </span>
            </button>
          );
        })}
      </div>
      <div className="text-center text-xs text-white/70">
        <span className="font-display font-black text-[var(--gold)]">
          {totalPlayers} players
        </span>
        {isPlusTier && (
          <span className="ml-1.5 inline-flex items-center gap-1 rounded bg-[var(--gold)]/20 px-1.5 py-0.5 align-middle text-[9px] font-black uppercase tracking-widest text-[var(--gold)] ring-1 ring-[var(--gold)]/40">
            <BplusIcon size={12} />
            Bimyah!+
          </span>
        )}
      </div>
      {locked ? (
        // In Discord Activity, B+ is excluded entirely: no upgrade prompt.
        !isDiscordActivity() && (
          <LiquidMetalButton
            onClick={() => void navigate({ to: "/plus" })}
            className="btn-3d btn-3d-dark inline-flex w-full items-center justify-center gap-2 text-sm"
          >
            🔒 Unlock with <BplusIcon size={18} /> Bimyah!+
          </LiquidMetalButton>
        )
      ) : (
        <LiquidMetalButton
          onClick={() => onStart(additional, allowPublic ? isPublic : false, spectate)}
          disabled={hosting}
          className={`btn-3d ${isPlusTier ? "btn-3d-gold" : "btn-3d-mint"} w-full text-sm disabled:opacity-50`}
        >
          {hosting ? "Starting…" : "Create Lobby"}
        </LiquidMetalButton>
      )}
      {hosting && (
        <div className="text-center text-xs text-white/60">Starting…</div>
      )}
      {error && (
        <div className="text-center text-xs text-[var(--player-red)]">{error}</div>
      )}
      <button onClick={onCancel} className="mt-8 text-xs text-white/50">Cancel</button>
    </>
  );
}
