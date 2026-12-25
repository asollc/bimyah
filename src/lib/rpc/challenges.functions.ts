import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { CHALLENGES, metricIncrements, type ChallengeCategory } from "@/lib/challenges";
import { entriesForUser } from "@/lib/challengesData.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

async function assertAdmin(userId: string) {
  const { data } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (!data) throw new Response("Forbidden", { status: 403 });
}

export type ChallengeEntry = {
  id: string;
  name: string;
  description: string;
  target: number;
  reward: number;
  progress: number;
  completed_at: string | null;
  category: ChallengeCategory;
  /** Seat sub category (2 to 8) the challenge belongs to. */
  seats: number;
};

/* ---------- Report a finished match (called by each human client) ---------- */
const reportSchema = z.object({
  game_code: z.string().min(1).max(64),
  match_number: z.number().int().min(1).max(10000),
  total_players: z.number().int().min(1).max(8),
  human_opponents: z.number().int().min(0).max(7),
  guest_opponents: z.number().int().min(0).max(7).optional().default(0),
  bot_opponents: z.number().int().min(0).max(7),
  full_room: z.boolean(),
  won: z.boolean(),
  hosted: z.boolean(),
  mode: z.enum(["standard", "tournament", "training"]),
  /** Match length in ms (Stats page fastest win / average length,
   *  Ronya 2026-11-09). Measured on the reporting client from the
   *  start of play to the win; optional so older clients still
   *  report. */
  duration_ms: z.number().int().min(0).max(7_200_000).optional().nullable().default(null),
  /** Piles the player had SET when the match ended (Stats page
   *  sets locked, Ronya 2026-11-09). Optional for older clients. */
  sets_locked: z.number().int().min(0).max(24).optional().default(0),
  /** Tournament point limit and whether the reporter took the
   *  championship (Leaderboards, Ronya 2026-11-19). Tournament
   *  reports only fire once a champion is decided, so a champion
   *  row marks a tournament the player won, at this point limit.
   *  Optional so older clients still report. */
  point_limit: z.number().int().min(1).max(1000).optional().nullable().default(null),
  champion: z.boolean().optional().default(false),
})
  // Interim consistency checks (audit M9). Match facts are still
  // client-reported until results are derived from a server-authoritative
  // game record; these refinements only reject payloads no real client
  // could produce, using the exact semantics of the GameTable payload.
  .refine((d) => d.total_players === 1 + d.human_opponents + d.bot_opponents, {
    message: "Player counts do not add up",
  })
  .refine((d) => d.guest_opponents <= d.human_opponents, {
    message: "Guest count exceeds human opponents",
  })
  .refine((d) => d.full_room === d.total_players >= 8, {
    message: "full_room does not match player count",
  })
  .refine((d) => !d.champion || (d.won && d.mode === "tournament" && d.point_limit !== null), {
    message: "Champion report is inconsistent",
  })
  .refine((d) => d.mode === "tournament" || d.point_limit === null, {
    message: "point_limit only applies to tournaments",
  });

export const reportMatchForChallenges = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => reportSchema.parse(d))
  .handler(async ({ context, data: reported }) => {
    const userId = context.userId;
    let data = reported;

    // Interim rate cap (audit M9): a real match takes minutes, so 40
    // reports an hour is far above legitimate play and bounds fabricated
    // report farming until match results are server-verified. Enforced
    // through the atomic rate-limit RPC, not a count-then-insert the
    // caller can race with concurrent reports (audit 2026-12-18
    // #25/#94).
    if (!(await checkRateLimit(`match-report:${userId}`, 40, 3600))) {
      throw new Error("Match report rate limit reached. Try again later.");
    }

    // Server-recorded result validation (Ronya decision 2026-12-12):
    // for a multiplayer room match, the host records the decided
    // match in game_match_results at the win transition. When that
    // record exists, every credited fact is derived from it and the
    // reporter's payload is ignored. A multiplayer report with no
    // host record earns nothing (the dedupe row is not burned, so a
    // report after the record lands can still count). Solo/bot and
    // training matches have no room record and keep the interim
    // client report with its consistency checks and rate cap; a
    // modified host can still forge its own room record until the
    // server-authoritative relay (design doc Option B) lands.
    // A report claiming human opponents must verify against the
    // server record whatever shape its game_code takes; a
    // non-conforming code used to skip verification entirely and
    // earn on client-claimed facts (audit 2026-12-18 #25). A
    // room-coded bot report verifies the same way (audit
    // 2026-12-25 #30): the host records bot room matches too, so
    // only local solo reports remain client-claimed. Those keep
    // bot challenge progress (the product's solo bot play) but
    // their champion, point limit, duration, and sets are stripped
    // below so fabricated reports cannot top leaderboards; making
    // solo results server-verified needs a server solo session,
    // which is a product decision.
    if (data.human_opponents > 0 && !/^[0-9]{4}$/.test(data.game_code)) {
      return {
        duplicate: false,
        completed: [] as { id: string; name: string; reward: number }[],
        bimbits_earned: 0,
        recruiter_activated: false,
      };
    }
    let roomInstanceId: string | null = null;
    let verifiedRoom = false;
    if (/^[0-9]{4}$/.test(data.game_code)) {
      type RecordSeat = {
        seat_id?: string;
        account_id?: string | null;
        is_bot?: boolean;
        guest?: boolean;
        sets_locked?: number;
        is_host?: boolean;
      };
      type MatchRecord = {
        room_instance_id: string | null;
        winner_seat: string | null;
        champion_seat: string | null;
        mode: string;
        point_limit: number | null;
        duration_ms: number | null;
        seats: RecordSeat[];
      };
      let record: MatchRecord | null = null;
      // The host records on the same win transition that triggers
      // this report; give it a few seconds to land.
      for (let attempt = 0; attempt < 6 && !record; attempt++) {
        // game_match_results postdates the generated Database types.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: row } = await (supabaseAdmin as any)
          .from("game_match_results")
          .select("room_instance_id, winner_seat, champion_seat, mode, point_limit, duration_ms, seats")
          .eq("code", data.game_code)
          .eq("match_number", data.match_number)
          .maybeSingle();
        if (row) record = row as MatchRecord;
        else if (attempt < 5) {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
      const unverified = {
        duplicate: false,
        completed: [] as { id: string; name: string; reward: number }[],
        bimbits_earned: 0,
        recruiter_activated: false,
      };
      const verified: MatchRecord | null = record;
      if (!verified || !Array.isArray(verified.seats)) return unverified;
      const mySeat = verified.seats.find((seat) => seat.account_id === userId);
      if (!mySeat?.seat_id) return unverified;
      roomInstanceId = verified.room_instance_id ?? null;
      verifiedRoom = true;
      const others = verified.seats.filter((seat) => seat.seat_id !== mySeat.seat_id);
      data = {
        ...data,
        total_players: verified.seats.length,
        human_opponents: others.filter((seat) => !seat.is_bot).length,
        guest_opponents: others.filter((seat) => !seat.is_bot && seat.guest).length,
        bot_opponents: others.filter((seat) => seat.is_bot).length,
        full_room: verified.seats.length >= 8,
        won: verified.winner_seat === mySeat.seat_id,
        hosted: mySeat.is_host === true,
        mode: (["standard", "tournament", "training"].includes(verified.mode)
          ? verified.mode
          : "standard") as typeof data.mode,
        duration_ms: verified.duration_ms ?? data.duration_ms,
        sets_locked: Math.min(24, Math.max(0, mySeat.sets_locked ?? 0)),
        point_limit: verified.point_limit,
        champion: verified.champion_seat === mySeat.seat_id,
      };
    }

    if (!verifiedRoom) {
      data = {
        ...data,
        champion: false,
        point_limit: null,
        duration_ms: null,
        sets_locked: 0,
      };
    }

    // Dedupe: a match counts once per player, however many times the
    // client fires (win effect re-runs, reconnects, Play Again races).
    const { error: dedupeErr } = await supabaseAdmin
      .from("challenge_match_reports")
      .insert({
        user_id: userId,
        game_code: data.game_code,
        match_number: data.match_number,
        room_instance_id: roomInstanceId,
      } as never);
    if (dedupeErr) {
      // 23505 = unique violation: already reported, nothing to do.
      if ((dedupeErr as { code?: string }).code === "23505") {
        return { duplicate: true, completed: [] as { id: string; name: string; reward: number }[], bimbits_earned: 0, recruiter_activated: false };
      }
      throw new Error(dedupeErr.message);
    }

    // Stats page (Ronya 2026-11-09): record the raw match behind the
    // same dedupe gate, so a match lands in match_stats exactly when
    // it counts for challenges. getMyStats merges these rows with
    // the historical challenge-progress baseline. A stats write must
    // never break challenge reporting, so failures are swallowed.
    try {
      await supabaseAdmin.from("match_stats").insert({
        user_id: userId,
        game_code: data.game_code,
        match_number: data.match_number,
        room_instance_id: roomInstanceId,
        total_players: data.total_players,
        human_opponents: data.human_opponents,
        guest_opponents: data.guest_opponents,
        bot_opponents: data.bot_opponents,
        hosted: data.hosted,
        won: data.won,
        mode: data.mode,
        duration_ms: data.duration_ms ?? null,
        sets_locked: data.sets_locked ?? 0,
        point_limit: data.point_limit ?? null,
        champion: data.champion ?? false,
      } as never);
    } catch {
      /* non-fatal: stats never block the game */
    }

    const increments = metricIncrements(data);
    const completed: { id: string; name: string; reward: number }[] = [];
    let bimbits_earned = 0;

    // Progress and rewards go through claim_challenge_progress
    // (migration 20261212030000): it locks the row, increments, and
    // credits in one transaction only on the completion transition,
    // so parallel reports cannot mint the same reward twice.
    for (const def of CHALLENGES) {
      // The unique First Match is completed separately below.
      if (def.id === "first-match") continue;
      // Seat sub categories (Ronya 2026-11-02): a match only counts
      // toward challenges for its exact player count.
      if (def.seats !== data.total_players) continue;
      const inc = increments[def.metric];
      if (!inc) continue;
      const { data: claim, error: claimErr } = await supabaseAdmin.rpc(
        "claim_challenge_progress",
        {
          _user_id: userId,
          _challenge_id: def.id,
          _increment: inc,
          _target: def.target,
          _reward: def.reward,
        },
      );
      if (claimErr) throw new Error(claimErr.message);
      if ((claim as { completed_now?: boolean } | null)?.completed_now) {
        completed.push({ id: def.id, name: def.name, reward: def.reward });
        bimbits_earned += def.reward;
      }
    }

    // The unique First Match (Ronya 2026-11-02): the first match a
    // player ever plays completes it, whatever kind of match it was,
    // and it exists only in that match's seat sub category, so the
    // size is recorded on the row. Players who somehow reach a report
    // without it completed (for example they only played bot matches
    // while it was a metric challenge) complete it on this match
    // instead, so everyone ends up with exactly one.
    const fmDef = CHALLENGES.find((c) => c.id === "first-match");
    if (fmDef) {
      const { data: fmClaim, error: fmErr } = await supabaseAdmin.rpc(
        "claim_one_time_challenge",
        {
          _user_id: userId,
          _challenge_id: "first-match",
          _reward: fmDef.reward,
          _seats: data.total_players,
        },
      );
      if (fmErr) throw new Error(fmErr.message);
      if ((fmClaim as { completed_now?: boolean } | null)?.completed_now) {
        completed.push({ id: fmDef.id, name: fmDef.name, reward: fmDef.reward });
        bimbits_earned += fmDef.reward;
      }
    }

    // Recruiter activation (Ronya 2026-11-03): the reporting player is
    // a recruit. They become an ACTIVE recruit the first time they
    // complete a real (non-training) match with at least one other
    // human player, at any seat count. The reporter is always a
    // registered account (this function requires auth), which covers
    // the "registered with an email" requirement. On activation the
    // sponsor earns 300 Bimbits and one Recruiter level: the level is
    // the progress of their 'recruiter' user_challenges row, so level
    // N always means N active recruits, and each next level needs one
    // more recruit than the last. recruit_activations is unique on
    // referred_id, so this can only ever fire once per recruit.
    let recruiter_activated = false;
    const otherHumans = data.total_players - 1 - data.bot_opponents;
    if (otherHumans >= 1 && data.mode !== "training") {
      try {
        const { data: ref } = await supabaseAdmin
          .from("referrals")
          .select("referrer_id")
          .eq("referred_id", userId)
          .maybeSingle();
        if (ref) {
          // Interim farming bound (audit M9): at most 10 recruiter
          // activations pay out per sponsor per day. The activation row
          // is not written when capped, so a legitimate recruit is
          // delayed to their next match, not lost. The cap runs
          // through the atomic rate-limit RPC keyed by sponsor, so
          // concurrent first matches cannot all observe a count
          // below 10 and pay out together (audit 2026-12-18 #93).
          // Already-activated recruits skip the bucket entirely.
          const { data: alreadyActivated } = await supabaseAdmin
            .from("recruit_activations")
            .select("id")
            .eq("referred_id", userId)
            .maybeSingle();
          if (alreadyActivated) {
            return { duplicate: false, completed, bimbits_earned, recruiter_activated };
          }
          if (
            !(await checkRateLimit(
              `recruiter-activation:${ref.referrer_id}`,
              10,
              24 * 3600,
            ))
          ) {
            return { duplicate: false, completed, bimbits_earned, recruiter_activated };
          }
          // Activation, sponsor credit, and progress in one
          // transaction (audit 2026-12-25 #99): a credit failure
          // rolls the activation back with it instead of stranding
          // the payout behind the unique referred_id row.
          const { data: activated, error: actErr } = await supabaseAdmin.rpc(
            "activate_recruit" as never,
            {
              _referrer_id: ref.referrer_id,
              _referred_id: userId,
              _game_code: data.game_code,
              _match_number: data.match_number,
            } as never,
          );
          if (actErr) throw new Error(actErr.message);
          recruiter_activated = activated === true;
        }
      } catch {
        // Recruiter bookkeeping must never break match reporting. The
        // activation row is the source of truth: if the credit failed
        // after the row landed, the recruit still counts as activated
        // exactly once rather than paying out twice.
      }
    }

    return { duplicate: false, completed, bimbits_earned, recruiter_activated };
  });

/* ---------- Complete the Guided Tutorial (Ronya 2026-11-18) ---------- */
/* Like Recruiter, the Complete Tutorial challenge lives outside the
   CHALLENGES catalog: it has no seat count and no match metric. The
   tutorial client reports once every topic is complete (its own
   check marks are the progress record, kept on the device); this
   function records the completion exactly once per account and pays
   the 1 Bimbit reward. Repeat calls are no-ops, so the achievement
   popup only ever fires for the first report. */
export const reportTutorialCompletion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const userId = context.userId;
    // Atomic claim (migration 20261212030000): the completion
    // transition and the 1 Bimbit credit happen in one transaction,
    // so parallel reports pay exactly once.
    const { data: claim, error: claimErr } = await supabaseAdmin.rpc(
      "claim_one_time_challenge",
      { _user_id: userId, _challenge_id: "complete-tutorial", _reward: 1 },
    );
    if (claimErr) throw new Error(claimErr.message);
    if (!(claim as { completed_now?: boolean } | null)?.completed_now) {
      return {
        completed: [] as { id: string; name: string; reward: number }[],
        bimbits_earned: 0,
      };
    }
    return {
      completed: [{ id: "complete-tutorial", name: "Complete Tutorial", reward: 1 }],
      bimbits_earned: 1,
    };
  });

/* ---------- My challenges (profile page) ---------- */
export const getMyChallenges = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const entries = await entriesForUser(context.userId);
    // Recruiter (Ronya 2026-11-03): progress is the count of active
    // recruits, which is also the sponsor's Recruiter level. It does
    // not live in the CHALLENGES catalog because it has no seat count:
    // any table size qualifies.
    const { data: rcRow } = await supabaseAdmin
      .from("user_challenges")
      .select("progress")
      .eq("user_id", context.userId)
      .eq("challenge_id", "recruiter")
      .maybeSingle();
    // Complete Tutorial (Ronya 2026-11-18): also outside the catalog;
    // the panel shows its card above Recruiter until it completes.
    const { data: tutRow } = await supabaseAdmin
      .from("user_challenges")
      .select("completed_at")
      .eq("user_id", context.userId)
      .eq("challenge_id", "complete-tutorial")
      .maybeSingle();
    return {
      entries,
      recruiter: { recruits: rcRow?.progress ?? 0, reward_per_recruit: 300 },
      tutorial: { completed_at: tutRow?.completed_at ?? null },
    };
  });

/* ---------- Admin: a member's challenges (admin user profile view) ---------- */
const adminUserSchema = z.object({ user_id: z.string().uuid() });

export const getAdminUserChallenges = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => adminUserSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    return { entries: await entriesForUser(data.user_id) };
  });
