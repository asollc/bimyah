import { createClient } from "npm:@supabase/supabase-js@2";
import { type StripeEnv, verifyWebhook, createStripeClient } from "../_shared/stripe.ts";

let _supabase: ReturnType<typeof createClient> | null = null;
function getSupabase() {
  if (!_supabase) {
    _supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );
  }
  return _supabase;
}
type SB = ReturnType<typeof createClient>;

/** Throw to make Stripe redeliver (dispatcher answers 500). Used for
 * grant failures after payment so a paid checkout is retried instead
 * of acknowledged and lost (audit 2026-12-18 #128). */
class RetryableError extends Error {}

/** Subscription sources that consumed a lifetime slot at grant time.
 * Gifts (stripe_gift_friend/stripe_gift_random), admin grants and
 * Discord entitlements never claim a slot, so revoking or restoring
 * them must not release/claim one (audit #33). */
const SLOT_SOURCES = new Set(["stripe", "paypal"]);

function planFromPriceId(priceId: string | undefined): "lifetime" | "monthly" | "annual" | null {
  if (priceId === "bplus_lifetime_onetime") return "lifetime";
  if (priceId === "bplus_monthly") return "monthly";
  if (priceId === "bplus_yearly") return "annual";
  return null;
}

const BIMBUCKS_AMOUNTS: Record<string, number> = {
  bimbucks_1000_onetime: 1000,
  bimbucks_5000_onetime: 5500,
  bimbucks_10000_onetime: 12000,
};

// ---------- Checkout claim state machine (audit #127/#128) ----------
// The payments row (unique stripe_session_id) is the atomic claim for
// every one-time checkout type. raw.state moves processing -> granted,
// or processing -> refund_pending -> refunded for terminal failures
// (sold out, already subscribed, gift recipient already current).
// A redelivery that finds a stale processing claim resumes it under a
// lease; a fresh one asks Stripe to retry later instead of racing.

const CLAIM_STALE_MS = 120_000;

async function acquireClaim(
  sb: SB,
  row: Record<string, unknown>,
): Promise<{ claim: any; won: boolean }> {
  const { data, error } = await sb.from("payments").insert(row).select("*").single();
  if (!error && data) return { claim: data, won: true };
  if ((error as any)?.code === "23505") {
    const { data: existing } = await sb
      .from("payments")
      .select("*")
      .eq("stripe_session_id", row.stripe_session_id as string)
      .maybeSingle();
    if (existing) return { claim: existing, won: false };
  }
  console.error("checkout claim insert failed:", error);
  throw new RetryableError("checkout claim insert failed");
}

async function patchClaim(
  sb: SB,
  claim: any,
  rawPatch: Record<string, unknown>,
  fields: Record<string, unknown> = {},
): Promise<any> {
  // Merge onto the freshest raw so a concurrent revoke's clawback
  // breakdown is not clobbered by our stale snapshot, and never
  // write grant progress back onto a refunded claim.
  const { data: fresh } = await sb
    .from("payments")
    .select("*")
    .eq("id", claim.id)
    .maybeSingle();
  if (fresh?.status === "refunded" && fields.status !== "refunded") {
    return fresh;
  }
  const base = (fresh ?? claim) as any;
  const raw = { ...((base.raw ?? {}) as Record<string, unknown>), ...rawPatch };
  const { data, error } = await sb
    .from("payments")
    .update({ ...fields, raw })
    .eq("id", claim.id)
    .select("*")
    .single();
  // A silently failed progress patch is how a redelivery re-applies
  // a credit (audit 2026-12-25 #45); make Stripe redeliver instead.
  if (error || !data) {
    console.error("claim patch failed:", error);
    throw new RetryableError("claim patch failed");
  }
  return data;
}

/** Refund the session payment intent and only then mark the claim
 * refunded. The idempotency key makes refund retries safe; a failure
 * leaves the claim refund_pending and throws so Stripe redelivers and
 * the refund is retried, never silently dropped. */
async function refundClaim(sb: SB, claim: any, session: any, env: StripeEnv, reason: string) {
  claim = await patchClaim(sb, claim, { state: "refund_pending", refund_reason: reason });
  const paymentIntentId: string | null =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent?.id ?? claim.stripe_payment_intent_id ?? null);
  if (!paymentIntentId) {
    console.error("Cannot refund claim without payment intent", claim.id, reason);
    throw new RetryableError("refund has no payment intent");
  }
  let refundId: string | null = null;
  try {
    const refund = await createStripeClient(env).refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: `bimyah-refund-${session.id}` },
    );
    refundId = refund.id;
  } catch (e: any) {
    // Stripe confirming the charge is already fully refunded is
    // confirmation the money went back; anything else retries.
    if (e?.code !== "charge_already_refunded") {
      console.error("Claim refund failed, will retry on redelivery:", e);
      throw new RetryableError("claim refund failed");
    }
  }
  await patchClaim(
    sb,
    claim,
    { state: "refunded", refund_id: refundId },
    { status: "refunded" },
  );
  await sb
    .from("bplus_gifts")
    .update({ status: "refunded" })
    .eq("stripe_session_id", session.id)
    .neq("status", "refunded");
}

/** Decide whether this delivery may run the grant for an existing
 * claim. Returns "proceed" or "done"; throws RetryableError when a
 * concurrent delivery holds the claim or a refund must be retried. */
async function ensureClaimUsable(
  sb: SB,
  claim: any,
  session: any,
  env: StripeEnv,
): Promise<"proceed" | "done"> {
  const raw = (claim.raw ?? {}) as Record<string, unknown>;
  if (claim.status === "refunded" || raw.state === "refunded" || raw.state === "granted") {
    return "done";
  }
  if (raw.state === "refund_pending") {
    await refundClaim(sb, claim, session, env, String(raw.refund_reason ?? "grant_failed"));
    return "done";
  }
  if (raw.state !== "processing") {
    // Legacy payment row from before the claim state machine: the
    // grant it records already happened.
    return "done";
  }
  if (raw.restore_resume) {
    // Dispute-won restore of a tombstone handed this claim to us;
    // clear the flag atomically so only one delivery proceeds.
    const { data: flipped } = await sb
      .from("payments")
      .update({ raw: { ...raw, restore_resume: false, lease_at: new Date().toISOString() } })
      .eq("id", claim.id)
      .eq("raw->>restore_resume", "true")
      .select("id");
    if (!flipped?.length) throw new RetryableError("restore claim already taken");
    return "proceed";
  }
  const leaseMs = Date.parse(String(raw.lease_at ?? claim.created_at ?? ""));
  if (!Number.isNaN(leaseMs) && Date.now() - leaseMs < CLAIM_STALE_MS) {
    throw new RetryableError("checkout claim in progress");
  }
  // Stale processing claim: take the lease atomically. The filter on
  // the old lease value means only one resuming delivery wins.
  const leaseFilter = raw.lease_at
    ? sb.from("payments").update({
        raw: { ...raw, lease_at: new Date().toISOString() },
      }).eq("id", claim.id).eq("raw->>lease_at", String(raw.lease_at))
    : sb.from("payments").update({
        raw: { ...raw, lease_at: new Date().toISOString() },
      }).eq("id", claim.id).is("raw->>lease_at", null);
  const { data: leased } = await leaseFilter.select("id");
  if (!leased?.length) throw new RetryableError("checkout claim lease lost");
  return "proceed";
}

/** Before granting, ask Stripe whether this session's money already
 * went back (full refund or an open/lost dispute). This closes the
 * refund-before-checkout ordering hole even when no tombstone could
 * be recorded (audit #58/#59). Throws RetryableError if Stripe cannot
 * be asked, rather than granting blind. */
async function sessionMoneyReturned(session: any, env: StripeEnv): Promise<boolean> {
  const paymentIntentId: string | null =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent?.id ?? null);
  if (!paymentIntentId) return false;
  let charge: any;
  try {
    const stripe = createStripeClient(env);
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["latest_charge"],
    });
    charge = pi.latest_charge;
    if (typeof charge === "string") charge = await stripe.charges.retrieve(charge);
    if (!charge) return false;
    if (
      charge.refunded === true ||
      (typeof charge.amount === "number" &&
        typeof charge.amount_refunded === "number" &&
        charge.amount_refunded >= charge.amount)
    ) {
      return true;
    }
    if (charge.disputed) {
      const disputes = await stripe.disputes.list({ charge: charge.id, limit: 10 });
      // A won dispute (or a closed inquiry) leaves the money with us.
      return disputes.data.some(
        (d: any) => d.status !== "won" && d.status !== "warning_closed",
      );
    }
    return false;
  } catch (e) {
    if (e instanceof RetryableError) throw e;
    console.error("Pre-grant Stripe charge check failed:", e);
    throw new RetryableError("pre-grant charge check failed");
  }
}

/** A claim still failing after this long is treated as permanent
 * (audit 2026-12-25 #180): refund instead of retrying until
 * Stripe gives up and keeping the money. */
const CLAIM_GIVE_UP_MS = 72 * 3600 * 1000;
function claimTooOld(claim: any): boolean {
  const created = Date.parse(String(claim?.created_at ?? ""));
  return !Number.isNaN(created) && Date.now() - created > CLAIM_GIVE_UP_MS;
}
function isPermanentDbError(error: any): boolean {
  return ["23503", "23505", "22P02", "23514"].includes(String(error?.code ?? ""));
}

function claimRow(session: any, env: StripeEnv, userId: string, raw: Record<string, unknown>) {
  return {
    user_id: userId,
    amount_cents: session.amount_total ?? 0,
    currency: (session.currency ?? "usd").toUpperCase(),
    plan: "lifetime",
    // Processing, not completed (audit 2026-12-25 #41): a refund
    // flipping this row must be distinguishable from a granted
    // payment, and grant finalization CASes out of this state.
    status: "processing",
    stripe_session_id: session.id,
    stripe_payment_intent_id:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : (session.payment_intent?.id ?? null),
    environment: env,
    raw: { ...raw, state: "processing", lease_at: new Date().toISOString() },
  };
}

// ---------- Gift and bimbucks grants ----------

/** Expire stale active rows so they do not block a lifetime grant,
 * and report a current subscription when one exists. */
async function currentSubscription(
  sb: SB,
  recipientUserId: string,
): Promise<{ id: string; source: string } | null> {
  const { data: existingRows, error } = await sb
    .from("subscriptions")
    .select("id, plan, current_period_end, source, created_at")
    .eq("user_id", recipientUserId)
    .eq("status", "active");
  if (error) throw new RetryableError("existing subscription read failed");
  for (const row of existingRows ?? []) {
    const expired =
      row.plan !== "lifetime" &&
      row.current_period_end &&
      Date.parse(row.current_period_end) <= Date.now();
    if (!expired) {
      return { id: row.id as string, source: row.source as string };
    }
    const { error: cancelErr } = await sb
      .from("subscriptions")
      .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
      .eq("id", row.id);
    if (cancelErr) throw new RetryableError("expired subscription cancel failed");
  }
  return null;
}

/** Grant lifetime and finalize the checkout claim in one database
 * transaction (audit 2026-12-25 #41/#42/#60). The subscription id
 * lands on the claim in the same commit, so ours means exactly
 * claim.subscription_id, never a same-source row from a concurrent
 * duplicate purchase. Outcomes: granted, refunded (a refund flipped
 * the claim first, nothing granted), already_plus, permanent. */
async function grantLifetimeViaClaim(
  sb: SB,
  claim: any,
  recipientUserId: string,
  env: StripeEnv,
  source: string,
  priceId: string,
  stripeCustomerId: string | null,
): Promise<{ outcome: string; subscriptionId: string | null }> {
  const { data, error } = await sb.rpc("grant_lifetime_claim", {
    _payment_id: claim.id,
    _user_id: recipientUserId,
    _source: source,
    _environment: env,
    _price_id: priceId,
    _stripe_customer_id: stripeCustomerId,
  });
  if (error) {
    console.error("grant_lifetime_claim failed:", error);
    if (isPermanentDbError(error)) return { outcome: "permanent", subscriptionId: null };
    throw new RetryableError("lifetime grant failed");
  }
  const result = (data ?? {}) as { outcome?: string; subscription_id?: string };
  return {
    outcome: result.outcome ?? "permanent",
    subscriptionId: result.subscription_id ?? null,
  };
}

async function handleGiftCheckout(session: any, env: StripeEnv) {
  if (session.payment_status !== "paid") return;
  const sb = getSupabase();
  const purchaserId: string = session.metadata.userId;
  const giftType: "friend" | "random" = session.metadata.giftType;
  const quantity = Math.max(1, Number(session.metadata.giftQuantity ?? 1));
  const recipientUserId: string | null = session.metadata.recipientUserId ?? null;
  const recipientEmail: string | null = session.metadata.recipientEmail ?? null;
  const currency = (session.currency ?? "usd").toUpperCase();
  const unitAmount = Math.round((session.amount_total ?? 500 * quantity) / quantity);

  // Atomic claim first (audit #127): concurrent duplicate deliveries
  // cannot both create gift rows or grants. The claim payment row is
  // also the purchaser's payment record for the gift.
  const { claim, won } = await acquireClaim(
    sb,
    claimRow(session, env, purchaserId, { kind: "gift", giftType, quantity }),
  );
  if (!won && (await ensureClaimUsable(sb, claim, session, env)) === "done") return;

  const { data: existingGifts } = await sb
    .from("bplus_gifts")
    .select("id")
    .eq("stripe_session_id", session.id)
    .limit(1);
  if (existingGifts?.length) {
    // Finalize only if a refund has not flipped the claim since
    // the lease was taken (audit 2026-12-25 #41).
    const rawNow = (claim.raw ?? {}) as Record<string, unknown>;
    await sb
      .from("payments")
      .update({
        status: "completed",
        raw: { ...rawNow, state: "granted" },
      })
      .eq("id", claim.id)
      .neq("status", "refunded");
    return;
  }

  if (giftType === "friend" && recipientUserId) {
    // Expire stale rows first; a current subscription that is not
    // this claim's own grant means the recipient already had B+
    // from another route or a concurrent duplicate gift (audit
    // 2026-12-25 #42), so this purchase refunds.
    const current = await currentSubscription(sb, recipientUserId);
    if (current && claim.subscription_id !== current.id) {
      const { error: giftErr } = await sb.from("bplus_gifts").insert({
        purchaser_id: purchaserId,
        gift_type: "friend",
        status: "pending",
        stripe_session_id: session.id,
        amount_cents: unitAmount,
        currency,
        environment: env,
        recipient_email: recipientEmail,
        recipient_user_id: recipientUserId,
        subscription_id: null,
      });
      if (giftErr && !isPermanentDbError(giftErr) && !claimTooOld(claim)) {
        throw new RetryableError("gift row insert failed");
      }
      await refundClaim(sb, claim, session, env, "recipient_already_plus");
      return;
    }
    let grant: { outcome: string; subscriptionId: string | null };
    try {
      grant = await grantLifetimeViaClaim(
        sb, claim, recipientUserId, env,
        "stripe_gift_friend", "bplus_lifetime_onetime", null,
      );
    } catch (e) {
      if (claimTooOld(claim)) {
        await refundClaim(sb, claim, session, env, "grant_failed_permanent");
        return;
      }
      throw e;
    }
    if (grant.outcome === "refunded") return; // refund won the race
    if (grant.outcome !== "granted" || !grant.subscriptionId) {
      // already_plus raced in, or a permanent failure such as a
      // deleted recipient: refund rather than retry forever (#180).
      await refundClaim(
        sb, claim, session, env,
        grant.outcome === "already_plus"
          ? "recipient_already_plus"
          : "grant_failed_permanent",
      );
      return;
    }
    const { error: giftErr } = await sb.from("bplus_gifts").insert({
      purchaser_id: purchaserId,
      gift_type: "friend",
      status: "fulfilled",
      stripe_session_id: session.id,
      amount_cents: unitAmount,
      currency,
      environment: env,
      recipient_email: recipientEmail,
      recipient_user_id: recipientUserId,
      subscription_id: grant.subscriptionId,
      allocated_at: new Date().toISOString(),
    });
    if (giftErr) {
      // The grant and claim already committed together; a resume
      // finds claim.subscription_id and retries only this row.
      if (isPermanentDbError(giftErr) || claimTooOld(claim)) {
        console.error("gift row insert permanently failed after grant:", giftErr);
        return;
      }
      throw new RetryableError("gift row insert failed");
    }
    return;
  }

  if (giftType === "random") {
    const { data, error } = await sb.rpc("grant_random_gifts_claim", {
      _payment_id: claim.id,
      _purchaser_id: purchaserId,
      _quantity: quantity,
      _unit_amount_cents: unitAmount,
      _currency: currency,
      _environment: env,
      _stripe_session_id: session.id,
    });
    if (error) {
      if (isPermanentDbError(error) || claimTooOld(claim)) {
        await refundClaim(sb, claim, session, env, "grant_failed_permanent");
        return;
      }
      throw new RetryableError("random gift grant failed");
    }
    const outcome = (data as { outcome?: string } | null)?.outcome;
    if (outcome === "permanent" || outcome === "missing") {
      await refundClaim(sb, claim, session, env, "grant_failed_permanent");
    }
    // granted, or refunded (a refund flipped the claim first and
    // no gift rows were created): either way this delivery is done.
  }
}

async function handleBimbucksCheckout(session: any, userId: string, priceId: string, env: StripeEnv) {
  if (session.payment_status !== "paid") return;
  const amount = BIMBUCKS_AMOUNTS[priceId];
  if (!amount) return;
  const sb = getSupabase();

  const { claim, won } = await acquireClaim(
    sb,
    claimRow(session, env, userId, { kind: "bimbucks", priceId, amount, session }),
  );
  if (!won && (await ensureClaimUsable(sb, claim, session, env)) === "done") return;

  // Credit and claim finalization in one transaction, idempotent
  // on the session key (audit 2026-12-25 #41/#45): a crash or
  // redelivery can neither double-credit nor credit after a
  // refund flipped the claim.
  const { data, error } = await sb.rpc("grant_bimbucks_claim", {
    _payment_id: claim.id,
    _user_id: userId,
    _amount: amount,
    _key: `bimbucks-checkout:${session.id}`,
  });
  if (error) {
    console.error("grant_bimbucks_claim failed:", error);
    if (isPermanentDbError(error) || claimTooOld(claim)) {
      await refundClaim(sb, claim, session, env, "grant_failed_permanent");
      return;
    }
    throw new RetryableError("bimbucks grant failed");
  }
  const outcome = (data as { outcome?: string } | null)?.outcome;
  if (outcome === "missing") {
    await refundClaim(sb, claim, session, env, "grant_failed_permanent");
  }
}

async function handleLifetimeCheckout(session: any, userId: string, priceId: string, env: StripeEnv) {
  const sb = getSupabase();
  const { claim, won } = await acquireClaim(
    sb,
    claimRow(session, env, userId, { kind: "lifetime", session }),
  );
  if (!won && (await ensureClaimUsable(sb, claim, session, env)) === "done") return;
  const raw = (claim.raw ?? {}) as Record<string, unknown>;
  const releaseSlot = async (record = true) => {
    if (raw.slot_claimed && !raw.slot_released) {
      await sb.rpc("release_lifetime_slot");
      if (record) await patchClaim(sb, claim, { slot_released: true });
    }
  };

  // Already subscribed by another route, or by a concurrent
  // duplicate checkout: only this claim's own recorded grant is
  // ours (audit 2026-12-25 #60). Anything else refunds and
  // releases any slot this claim took.
  const current = await currentSubscription(sb, userId);
  if (current && claim.subscription_id !== current.id) {
    await releaseSlot();
    await refundClaim(sb, claim, session, env, "already_subscribed");
    return;
  }
  if (current && claim.subscription_id === current.id) return;

  if (!raw.slot_claimed) {
    const { data: claimed, error: claimErr } = await sb.rpc("claim_lifetime_slot");
    if (claimErr) {
      console.error("claim_lifetime_slot failed:", claimErr);
      throw new RetryableError("claim_lifetime_slot failed");
    }
    if (!claimed) {
      await refundClaim(sb, claim, session, env, "sold_out");
      return;
    }
    await patchClaim(sb, claim, { slot_claimed: true });
    raw.slot_claimed = true;
  }

  let grant: { outcome: string; subscriptionId: string | null };
  try {
    grant = await grantLifetimeViaClaim(
      sb, claim, userId, env, "stripe", priceId, session.customer ?? null,
    );
  } catch (e) {
    if (claimTooOld(claim)) {
      await releaseSlot();
      await refundClaim(sb, claim, session, env, "grant_failed_permanent");
      return;
    }
    throw e;
  }
  if (grant.outcome === "granted") return;
  // refunded: a refund flipped the claim first, nothing granted.
  // already_plus / permanent: this purchase granted nothing.
  // Either way the slot this claim took goes back (#60/#180).
  await releaseSlot(grant.outcome !== "refunded");
  if (grant.outcome !== "refunded") {
    await refundClaim(
      sb, claim, session, env,
      grant.outcome === "already_plus"
        ? "already_subscribed"
        : "grant_failed_permanent",
    );
  }
}

async function handleCheckoutCompleted(session: any, env: StripeEnv) {
  const userId: string | undefined = session.metadata?.userId;
  const priceId: string | undefined = session.metadata?.priceId;
  if (!userId || !priceId) {
    console.error("checkout.session.completed missing metadata", session.id);
    return;
  }
  const isBimbucks = !!BIMBUCKS_AMOUNTS[priceId];
  const isGift = priceId === "bplus_gift_friend_onetime" || priceId === "bplus_gift_random_onetime";
  const isLifetime = priceId === "bplus_lifetime_onetime";
  if (!isBimbucks && !isGift && !isLifetime) return; // subscriptions handled separately
  if (session.payment_status !== "paid") return;

  const sb = getSupabase();
  // Refund/dispute tombstone recorded before this delivery arrived:
  // the money already went back, grant nothing (audit #58/#59).
  const { data: existing } = await sb
    .from("payments")
    .select("id, status, raw")
    .eq("stripe_session_id", session.id)
    .maybeSingle();
  if (existing?.status === "refunded" && (existing.raw as any)?.tombstone) return;

  if (await sessionMoneyReturned(session, env)) {
    if (!existing) {
      await sb.from("payments").insert({
        user_id: userId,
        amount_cents: session.amount_total ?? 0,
        currency: (session.currency ?? "usd").toUpperCase(),
        plan: "lifetime",
        status: "refunded",
        stripe_session_id: session.id,
        stripe_payment_intent_id:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : (session.payment_intent?.id ?? null),
        environment: env,
        raw: {
          tombstone: true,
          kind: isBimbucks ? "bimbucks" : isGift ? "gift" : "lifetime",
          priceId,
          amount: isBimbucks ? BIMBUCKS_AMOUNTS[priceId] : undefined,
          session,
        },
      });
    }
    console.log("Checkout money already returned, not granting", session.id);
    return;
  }

  if (isBimbucks) return handleBimbucksCheckout(session, userId, priceId, env);
  if (isGift) return handleGiftCheckout(session, env);
  return handleLifetimeCheckout(session, userId, priceId, env);
}
async function handleSubscriptionUpsert(
  subscription: any,
  env: StripeEnv,
  eventCreated?: number,
) {
  const userId: string | undefined = subscription.metadata?.userId;
  const priceId: string | undefined =
    subscription.metadata?.priceId ||
    subscription.items?.data?.[0]?.price?.metadata?.lovable_external_id;
  if (!userId) {
    console.error("subscription event missing userId", subscription.id);
    return;
  }
  const plan = planFromPriceId(priceId);
  if (!plan || plan === "lifetime") return;

  const item = subscription.items?.data?.[0];
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;
  const status = subscription.status === "active" || subscription.status === "trialing"
    ? "active"
    : subscription.status === "past_due"
      ? "past_due"
      : "cancelled";

  const sb = getSupabase();

  // Resurrection and ordering guards (audit 2026-12-25 #43/#44):
  // every guard read and write checks its error and throws so
  // Stripe redelivers, and an event at or before the last applied
  // event creation time is stale for every transition, not only
  // cancelled-to-active.
  const { data: existingSub, error: readErr } = await sb
    .from("subscriptions")
    .select("status, cancelled_at, revoked_at, last_stripe_event_created")
    .eq("stripe_subscription_id", subscription.id)
    .maybeSingle();
  if (readErr) {
    console.error("subscription guard read failed:", readErr);
    throw new RetryableError("subscription guard read failed");
  }
  const lastApplied = (existingSub as any)?.last_stripe_event_created;
  if (
    eventCreated &&
    typeof lastApplied === "number" &&
    eventCreated <= lastApplied
  ) {
    console.log("Ignoring stale subscription event for", subscription.id);
    return;
  }
  if (existingSub?.status === "cancelled" && status === "active") {
    const cancelledMs = existingSub.cancelled_at
      ? Date.parse(existingSub.cancelled_at)
      : NaN;
    if (
      eventCreated &&
      !Number.isNaN(cancelledMs) &&
      eventCreated * 1000 <= cancelledMs
    ) {
      console.log("Ignoring stale subscription event for", subscription.id);
      return;
    }
  }
  if ((existingSub as any)?.revoked_at && status === "active") {
    console.log("Subscription revoked locally, not reactivating", subscription.id);
    return;
  }

  const row = {
    user_id: userId,
    plan,
    status,
    source: "stripe",
    environment: env,
    price_id: priceId,
    stripe_subscription_id: subscription.id,
    stripe_customer_id: subscription.customer,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    cancel_at_period_end: !!subscription.cancel_at_period_end,
    last_stripe_event_created: eventCreated ?? lastApplied ?? null,
  };
  if (existingSub) {
    // Conditional on still being the newest event, so a concurrent
    // newer delivery that landed after our read is not overwritten.
    let update = sb.from("subscriptions").update(row)
      .eq("stripe_subscription_id", subscription.id);
    if (eventCreated) {
      update = update.or(
        `last_stripe_event_created.is.null,last_stripe_event_created.lt.${eventCreated}`,
      );
    }
    const { error: updateErr } = await update;
    if (updateErr) {
      console.error("subscription update failed:", updateErr);
      throw new RetryableError("subscription update failed");
    }
    return;
  }
  const { error: insertErr } = await sb.from("subscriptions").insert(row);
  if (insertErr) {
    if ((insertErr as any).code === "23505") {
      // A concurrent delivery created the row; retry as an update
      // on redelivery rather than acking a lost grant.
      throw new RetryableError("subscription insert raced");
    }
    console.error("subscription insert failed:", insertErr);
    throw new RetryableError("subscription insert failed");
  }
}

async function handleSubscriptionDeleted(
  subscription: any,
  env: StripeEnv,
  eventCreated?: number,
) {
  const sb = getSupabase();
  const { data: existingSub, error: readErr } = await sb
    .from("subscriptions")
    .select("last_stripe_event_created")
    .eq("stripe_subscription_id", subscription.id)
    .maybeSingle();
  if (readErr) {
    console.error("subscription delete guard read failed:", readErr);
    throw new RetryableError("subscription delete guard read failed");
  }
  const lastApplied = (existingSub as any)?.last_stripe_event_created;
  if (
    eventCreated &&
    typeof lastApplied === "number" &&
    eventCreated <= lastApplied
  ) {
    console.log("Ignoring stale subscription deletion for", subscription.id);
    return;
  }
  // cancelled_at records the Stripe event time, not processing time, so
  // the upsert ordering guard can tell a delayed pre-deletion update
  // from a genuine later event.
  let update = sb
    .from("subscriptions")
    .update({
      status: "cancelled",
      cancelled_at: eventCreated
        ? new Date(eventCreated * 1000).toISOString()
        : new Date().toISOString(),
      last_stripe_event_created: eventCreated ?? lastApplied ?? null,
    })
    .eq("stripe_subscription_id", subscription.id)
    .eq("environment", env);
  if (eventCreated) {
    update = update.or(
      `last_stripe_event_created.is.null,last_stripe_event_created.lt.${eventCreated}`,
    );
  }
  const { error } = await update;
  if (error) {
    console.error("subscription delete update failed:", error);
    throw new RetryableError("subscription delete update failed");
  }
}

// ---------- Refunds and chargebacks ----------
// A refunded or disputed one-time purchase must lose what it granted:
// lifetime subscription, founding membership, lifetime slot (only when
// the grant claimed one), every gift row for the session, or credited
// bimbucks including amounts already transferred onward. Partial
// refunds do not revoke. Every money/entitlement move is gated on
// winning a status transition so concurrent duplicate deliveries
// cannot double-clawback or double-credit (audit #129).

async function cancelSubscriptionRow(
  sb: SB,
  subscriptionId: string,
  revokedBy: string = "refund",
) {
  const now = new Date().toISOString();
  const { data: flipped, error } = await sb
    .from("subscriptions")
    .update({
      status: "cancelled",
      cancelled_at: now,
      revoked_at: now,
      revoked_by: revokedBy,
    })
    .eq("id", subscriptionId)
    .eq("status", "active")
    .select("user_id, plan, source");
  if (error) throw new RetryableError("subscription cancel failed");
  const row = flipped?.[0] ?? null;
  if (!row) return null;
  if (row.plan === "lifetime") {
    if (SLOT_SOURCES.has(row.source)) await sb.rpc("release_lifetime_slot");
    const { data: remaining } = await sb
      .from("subscriptions")
      .select("id")
      .eq("user_id", row.user_id)
      .eq("plan", "lifetime")
      .eq("status", "active")
      .limit(1);
    if (!remaining || remaining.length === 0) {
      await sb.from("founding_members").delete().eq("user_id", row.user_id);
    }
  }
  return row;
}

async function reactivateSubscriptionRow(
  sb: SB,
  subscriptionId: string,
  disputeRevokedAt?: string | null,
) {
  // An admin revocation recorded after the dispute must survive a
  // dispute-won restore (audit 2026-12-25 #181): refuse when the
  // row carries the admin marker, or when revoked_at was stamped
  // well after this dispute's own cancellation.
  const { data: current, error: readErr } = await sb
    .from("subscriptions")
    .select("status, revoked_at, revoked_by")
    .eq("id", subscriptionId)
    .maybeSingle();
  if (readErr) throw new RetryableError("subscription restore read failed");
  if (!current || current.status !== "cancelled") return null;
  if ((current as any).revoked_by === "admin") {
    console.log("Admin-revoked subscription not restored", subscriptionId);
    return null;
  }
  if (
    disputeRevokedAt &&
    current.revoked_at &&
    Date.parse(current.revoked_at) > Date.parse(disputeRevokedAt) + 60_000
  ) {
    console.log("Later revocation not cleared by dispute restore", subscriptionId);
    return null;
  }
  const { data: flipped, error } = await sb
    .from("subscriptions")
    .update({ status: "active", cancelled_at: null, revoked_at: null, revoked_by: null })
    .eq("id", subscriptionId)
    .eq("status", "cancelled")
    .or("revoked_by.is.null,revoked_by.neq.admin")
    .select("user_id, plan, source");
  if (error) throw new RetryableError("subscription restore failed");
  const row = flipped?.[0] ?? null;
  if (!row) return null;
  if (row.plan === "lifetime") {
    if (SLOT_SOURCES.has(row.source)) {
      const { data: claimed } = await sb.rpc("claim_lifetime_slot");
      if (!claimed) {
        // The buyer paid and won the dispute; a quota that filled in
        // the meantime does not override restoring their grant.
        console.error("Restored lifetime exceeds quota for", row.user_id);
      }
    }
    await sb.from("founding_members").insert({ user_id: row.user_id }).select();
  }
  return row;
}

/** Where a bimbucks clawback comes from (audit #35): the purchaser's
 * current balance first, then recipients of transfers the purchaser
 * sent since the purchase (most recent first), then the purchaser
 * again into negative for anything spent on inventory, which cannot
 * be un-spent here. The breakdown is stored on the payment so a
 * dispute-won restore reverses exactly these debits. */
async function planBimbucksClawback(sb: SB, payment: any, amount: number) {
  const { data: wallet, error: walletErr } = await sb
    .from("wallets")
    .select("bimbucks")
    .eq("user_id", payment.user_id)
    .maybeSingle();
  if (walletErr) throw new RetryableError("clawback wallet read failed");
  const balance = Math.max(0, wallet?.bimbucks ?? 0);
  let fromPurchaser = Math.min(amount, balance);
  let remaining = amount - fromPurchaser;
  const breakdown: { user_id: string; amount: number }[] = [];
  // Every transfer since purchase, paginated (audit 2026-12-25
  // #59): a 100-row cap let a large early transfer to an alt hide
  // under 100 tiny later ones. Aggregated per recipient.
  const byRecipient = new Map<string, number>();
  for (let page = 0; remaining > 0; page++) {
    const { data: transfers, error } = await sb
      .from("bimbuck_transfers")
      .select("recipient_id, amount")
      .eq("sender_id", payment.user_id)
      .gte("created_at", payment.created_at)
      .order("created_at", { ascending: false })
      .range(page * 1000, page * 1000 + 999);
    if (error) throw new RetryableError("clawback transfer scan failed");
    if (!transfers || transfers.length === 0) break;
    for (const t of transfers) {
      if (remaining <= 0) break;
      const take = Math.min(t.amount, remaining);
      if (take > 0) {
        byRecipient.set(t.recipient_id, (byRecipient.get(t.recipient_id) ?? 0) + take);
        remaining -= take;
      }
    }
    if (transfers.length < 1000) break;
  }
  for (const [userId, amt] of byRecipient) {
    breakdown.push({ user_id: userId, amount: amt });
  }
  if (remaining > 0) fromPurchaser += remaining;
  if (fromPurchaser > 0) breakdown.unshift({ user_id: payment.user_id, amount: fromPurchaser });
  return breakdown;
}

/** Apply stored clawback/restore debits or credits, resuming from
 * the recorded count so a crash mid-way heals on redelivery without
 * double-applying the entries already done. */
async function finishBimbucksMoves(
  sb: SB,
  payment: any,
  direction: "clawback" | "restore",
) {
  const raw = { ...((payment.raw ?? {}) as Record<string, unknown>) };
  const moves = (raw.clawback as { user_id: string; amount: number }[] | undefined) ?? [];
  const doneKey = direction === "clawback" ? "clawback_done" : "restore_done";
  const generation = Number(raw.clawback_generation ?? 0);
  let done = Number(raw[doneKey] ?? 0);
  for (; done < moves.length; done++) {
    // Idempotent per payment, generation, direction, and move
    // (audit 2026-12-25 #45): a crash between credit and the
    // progress patch replays as a no-op, not a second debit.
    const { error } = await sb.rpc("credit_bimbucks_idempotent", {
      _key: `bimbucks-${direction}:${payment.id}:${generation}:${done}`,
      _user_id: moves[done].user_id,
      _amount: direction === "clawback" ? -moves[done].amount : moves[done].amount,
    });
    if (error) {
      await patchClaim(sb, payment, { [doneKey]: done });
      throw new RetryableError(`bimbucks ${direction} failed`);
    }
    await patchClaim(sb, payment, { [doneKey]: done + 1 });
  }
  await patchClaim(sb, payment, {
    [direction === "clawback" ? "clawback_state" : "restore_state"]: "done",
  });
}

function bimbucksAmount(raw: Record<string, unknown>): number | null {
  if (typeof raw.amount === "number") return raw.amount;
  return BIMBUCKS_AMOUNTS[String(raw.priceId ?? "")] ?? null;
}

/** Revoke one payment's grant. Returns true only for the delivery
 * that flipped completed -> refunded. */
async function revokePaymentGrant(sb: SB, payment: any, disputeId: string | null) {
  const raw = { ...((payment.raw ?? {}) as Record<string, unknown>) };
  // Only a grant that actually landed gets clawed back: a refund
  // flipping a still-processing claim means the credit RPC will
  // refuse, so debiting here would take money never credited.
  const wasGranted =
    raw.granted === true ||
    raw.state === "granted" ||
    (raw.state === undefined && payment.status === "completed");
  raw.granted = wasGranted;
  if (raw.kind === "bimbucks" && wasGranted) {
    const amount = bimbucksAmount(raw);
    if (amount) {
      // Re-plan on every revoke transition (audit 2026-12-25
      // #46): a dispute-won restore keeps the old breakdown, and
      // reusing it with clawback_done at the move count debited
      // nothing on the second refund. A fresh generation also
      // keys the idempotent moves apart from the first cycle.
      raw.clawback = await planBimbucksClawback(sb, payment, amount);
      raw.clawback_state = "pending";
      raw.clawback_done = 0;
      raw.restore_state = undefined;
      raw.restore_done = 0;
      raw.clawback_generation = Number(raw.clawback_generation ?? 0) + 1;
    }
  }
  if (disputeId) raw.revoked_by_dispute = disputeId;
  raw.state = "refunded";
  raw.dispute_revoked_at = new Date().toISOString();
  // Flip from completed or processing (audit 2026-12-25 #41): a
  // grant still in flight finalizes through the claim RPCs, which
  // see this refunded status under the row lock and grant nothing.
  const { data: flipped, error: flipErr } = await sb
    .from("payments")
    .update({ status: "refunded", raw })
    .eq("id", payment.id)
    .in("status", ["completed", "processing"])
    .select("*");
  if (flipErr) throw new RetryableError("payment revoke flip failed");
  const row = flipped?.[0];
  if (!row) return false;
  if (raw.kind === "bimbucks" && raw.clawback) {
    await finishBimbucksMoves(sb, row, "clawback");
  }
  if (row.subscription_id) {
    await cancelSubscriptionRow(
      sb, row.subscription_id, disputeId ? `dispute:${disputeId}` : "refund",
    );
  }
  return true;
}

/** Restore one payment's grant after a won dispute. Returns true
 * only for the delivery that flipped refunded -> completed. A
 * tombstone (grant never happened) is handed back to the checkout
 * handler as a resumable claim instead. */
async function restorePaymentGrant(sb: SB, payment: any, disputeId: string, env: StripeEnv) {
  const raw = { ...((payment.raw ?? {}) as Record<string, unknown>) };
  delete raw.revoked_by_dispute;
  if (raw.tombstone && raw.session) {
    const { data: flipped } = await sb
      .from("payments")
      .update({
        status: "processing",
        raw: { ...raw, tombstone: false, state: "processing", restore_resume: true },
      })
      .eq("id", payment.id)
      .eq("status", "refunded")
      .select("id");
    if (!flipped?.length) return false;
    await handleCheckoutCompleted(raw.session, env);
    return true;
  }
  raw.dispute_won_restored = disputeId;
  if (raw.kind === "bimbucks" && raw.clawback) {
    raw.restore_state = "pending";
    raw.restore_done = 0;
  }
  const { data: flipped } = await sb
    .from("payments")
    .update({ status: "completed", raw })
    .eq("id", payment.id)
    .eq("status", "refunded")
    .select("*");
  const row = flipped?.[0];
  if (!row) return false;
  if (raw.kind === "bimbucks") {
    if (raw.clawback) {
      await finishBimbucksMoves(sb, row, "restore");
    } else {
      // Legacy payment revoked before clawback breakdowns existed:
      // the purchaser was debited, so the purchaser is credited.
      const amount = bimbucksAmount(raw);
      if (amount && raw.granted === true) {
        const { error } = await sb.rpc("credit_bimbucks_idempotent", {
          _key: `bimbucks-legacy-restore:${row.id}:${disputeId}`,
          _user_id: row.user_id,
          _amount: amount,
        });
        if (error) throw new RetryableError("legacy bimbucks restore failed");
      }
    }
  }
  if (row.subscription_id) {
    await reactivateSubscriptionRow(
      sb, row.subscription_id,
      typeof raw.dispute_revoked_at === "string" ? raw.dispute_revoked_at : null,
    );
  }
  return true;
}

/** Cancel every gift allocation for a session (audit #34), not just
 * the one holding a payment row. Only subscriptions the gift itself
 * created (gift sources) are cancelled, so a legacy gift row pointing
 * at a pre-existing subscription cannot strip it (audit #57). */
async function revokeGiftsForSession(sb: SB, sessionId: string) {
  const { data: gifts } = await sb
    .from("bplus_gifts")
    .select("id, status, subscription_id")
    .eq("stripe_session_id", sessionId);
  for (const gift of gifts ?? []) {
    if (gift.status !== "refunded") {
      await sb
        .from("bplus_gifts")
        .update({ status: "refunded" })
        .eq("id", gift.id)
        .neq("status", "refunded");
    }
    if (gift.subscription_id) {
      const { data: sub } = await sb
        .from("subscriptions")
        .select("source")
        .eq("id", gift.subscription_id)
        .maybeSingle();
      if (sub && (sub.source === "stripe_gift_friend" || sub.source === "stripe_gift_random")) {
        await cancelSubscriptionRow(sb, gift.subscription_id, "refund");
      }
    }
  }
  return gifts ?? [];
}

async function restoreGiftsForSession(sb: SB, sessionId: string) {
  const { data: gifts } = await sb
    .from("bplus_gifts")
    .select("id, status, subscription_id")
    .eq("stripe_session_id", sessionId);
  for (const gift of gifts ?? []) {
    if (gift.status !== "refunded") continue;
    const { data: flipped } = await sb
      .from("bplus_gifts")
      .update({ status: gift.subscription_id ? "fulfilled" : "pending" })
      .eq("id", gift.id)
      .eq("status", "refunded")
      .select("id");
    if (flipped?.length && gift.subscription_id) {
      await reactivateSubscriptionRow(sb, gift.subscription_id);
    }
  }
}

interface ChargeContext {
  payments: any[];
  gifts: any[];
  sessionId: string | null;
  session: any | null;
}

async function chargeContext(sb: SB, charge: any, env: StripeEnv): Promise<ChargeContext> {
  const paymentIntentId: string | null =
    typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : (charge.payment_intent?.id ?? null);
  let payments: any[] = [];
  if (paymentIntentId) {
    const { data } = await sb
      .from("payments")
      .select("*")
      .eq("stripe_payment_intent_id", paymentIntentId);
    payments = data ?? [];
  }
  let sessionId: string | null =
    payments.find((p) => p.stripe_session_id)?.stripe_session_id ?? null;
  let session: any | null = null;
  if (!sessionId && paymentIntentId) {
    try {
      const sessions = await createStripeClient(env).checkout.sessions.list({
        payment_intent: paymentIntentId,
        limit: 1,
      });
      session = sessions.data?.[0] ?? null;
      sessionId = session?.id ?? null;
    } catch (e) {
      console.error("Charge session lookup failed:", e);
    }
  }
  if (sessionId && payments.length === 0) {
    const { data } = await sb
      .from("payments")
      .select("*")
      .eq("stripe_session_id", sessionId);
    payments = data ?? [];
  }
  let gifts: any[] = [];
  if (sessionId) {
    const { data } = await sb
      .from("bplus_gifts")
      .select("id, status, subscription_id")
      .eq("stripe_session_id", sessionId);
    gifts = data ?? [];
  }
  return { payments, gifts, sessionId, session };
}

function chargeFullyRefunded(charge: any): boolean {
  return (
    charge.refunded === true ||
    (typeof charge.amount === "number" &&
      typeof charge.amount_refunded === "number" &&
      charge.amount_refunded >= charge.amount)
  );
}

/** Record a refund/dispute tombstone when the grant has not happened
 * yet, so the delayed checkout delivery grants nothing (audit
 * #58/#59). Returns false when a payment row raced in first, meaning
 * the caller should re-read and revoke it instead. */
async function recordTombstone(
  sb: SB,
  ctx: ChargeContext,
  charge: any,
  env: StripeEnv,
  disputeId: string | null,
): Promise<boolean> {
  const session = ctx.session;
  const userId: string | undefined = session?.metadata?.userId;
  if (!session || !userId) {
    // No session metadata to key a tombstone on. The pre-grant Stripe
    // charge check in handleCheckoutCompleted is the backstop.
    console.error("Refund/dispute matched nothing and no session metadata", charge.id);
    return true;
  }
  const priceId: string = session.metadata?.priceId ?? "";
  const isBimbucks = !!BIMBUCKS_AMOUNTS[priceId];
  const isGift = priceId.startsWith("bplus_gift_");
  const { error } = await sb.from("payments").insert({
    user_id: userId,
    amount_cents: charge.amount ?? session.amount_total ?? 0,
    currency: (charge.currency ?? session.currency ?? "usd").toUpperCase(),
    plan: "lifetime",
    status: "refunded",
    stripe_session_id: session.id,
    stripe_payment_intent_id:
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : (charge.payment_intent?.id ?? null),
    environment: env,
    raw: {
      tombstone: true,
      kind: isBimbucks ? "bimbucks" : isGift ? "gift" : "lifetime",
      priceId,
      amount: isBimbucks ? BIMBUCKS_AMOUNTS[priceId] : undefined,
      session,
      ...(disputeId ? { revoked_by_dispute: disputeId } : {}),
    },
  });
  if (error) {
    if ((error as any).code === "23505") return false;
    console.error("Tombstone insert failed:", error);
    throw new RetryableError("tombstone insert failed");
  }
  return true;
}

async function revokeCharge(sb: SB, charge: any, env: StripeEnv, disputeId: string | null) {
  let ctx = await chargeContext(sb, charge, env);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const payment of ctx.payments) {
      if (payment.status === "completed" || payment.status === "processing") {
        await revokePaymentGrant(sb, payment, disputeId);
      } else if (payment.status === "refunded") {
        const raw = (payment.raw ?? {}) as Record<string, unknown>;
        if (!disputeId && raw.revoked_by_dispute) {
          // A full refund after a dispute supersedes the dispute
          // marker, so a later dispute-won cannot resurrect the
          // grant (audit #56).
          const next = { ...raw, refunded_after_dispute: true };
          delete next.revoked_by_dispute;
          await sb.from("payments").update({ raw: next }).eq("id", payment.id);
        }
        if (raw.clawback_state === "pending") {
          await finishBimbucksMoves(sb, payment, "clawback");
        }
      }
    }
    if (ctx.sessionId) await revokeGiftsForSession(sb, ctx.sessionId);
    if (ctx.payments.length || ctx.gifts.length) return ctx;
    // Nothing granted yet: tombstone it. If a claim raced in, loop
    // once more and revoke that instead.
    if (await recordTombstone(sb, ctx, charge, env, disputeId)) return ctx;
    ctx = await chargeContext(sb, charge, env);
  }
  return ctx;
}

async function handleChargeRefunded(charge: any, env: StripeEnv) {
  if (!chargeFullyRefunded(charge)) return;
  const sb = getSupabase();
  const ctx = await revokeCharge(sb, charge, env, null);
  // A fully refunded recurring charge revokes B+ like the dispute
  // path does (audit 2026-12-25 #182). A tombstone-only payment
  // row is not a one-time grant and must not suppress this.
  const oneTimeGrant =
    ctx.payments.some((p) => !(p.raw as any)?.tombstone) || ctx.gifts.length > 0;
  if (!oneTimeGrant && charge.customer) {
    const { data: subs, error } = await sb
      .from("subscriptions")
      .select("id")
      .eq("stripe_customer_id", charge.customer)
      .eq("status", "active")
      .neq("plan", "lifetime");
    if (error) throw new RetryableError("recurring refund subscription read failed");
    for (const sub of subs ?? []) {
      await cancelSubscriptionRow(sb, sub.id, "refund");
    }
  }
}

async function handleDispute(dispute: any, env: StripeEnv, phase: "created" | "closed") {
  const sb = getSupabase();
  const chargeId: string | null =
    typeof dispute.charge === "string" ? dispute.charge : (dispute.charge?.id ?? null);
  if (!chargeId) return;
  // Always retrieve fresh: the embedded charge can predate a refund,
  // and the won path must not restore a refunded grant (audit #56).
  let charge: any = typeof dispute.charge === "object" ? dispute.charge : null;
  try {
    charge = await createStripeClient(env).charges.retrieve(chargeId);
  } catch (e) {
    console.error("Dispute charge lookup failed:", e);
    if (!charge?.payment_intent) throw new RetryableError("dispute charge lookup failed");
  }

  if (phase === "created" || dispute.status === "lost") {
    const ctx = await revokeCharge(sb, charge, env, dispute.id ?? null);
    const sessionPriceId = String(ctx.session?.metadata?.priceId ?? "");
    const oneTimeSession =
      !!BIMBUCKS_AMOUNTS[sessionPriceId] ||
      sessionPriceId === "bplus_lifetime_onetime" ||
      sessionPriceId.startsWith("bplus_gift_");
    const onlyTombstones = ctx.payments.every((p) => (p.raw as any)?.tombstone);
    if (onlyTombstones && ctx.gifts.length === 0 && !oneTimeSession && charge.customer) {
      // Recurring subscription chargeback with no one-time payment
      // row: cancel the linked subscription so B+ does not ride on a
      // charged-back invoice.
      const { data: subs } = await sb
        .from("subscriptions")
        .select("id")
        .eq("stripe_customer_id", charge.customer)
        .eq("status", "active")
        .neq("plan", "lifetime");
      for (const sub of subs ?? []) {
        await cancelSubscriptionRow(sb, sub.id, `dispute:${dispute.id}`);
      }
    }
    return;
  }

  if (dispute.status !== "won") return;
  const ctx = await chargeContext(sb, charge, env);
  if (chargeFullyRefunded(charge)) {
    // Refunded and disputed: the money went back, restore nothing
    // and clear the marker so no later event resurrects it (#56).
    for (const payment of ctx.payments) {
      const raw = (payment.raw ?? {}) as Record<string, unknown>;
      if (raw.revoked_by_dispute === dispute.id) {
        const next = { ...raw, refunded_after_dispute: true };
        delete next.revoked_by_dispute;
        await sb.from("payments").update({ raw: next }).eq("id", payment.id);
      }
    }
    return;
  }
  let giftRestoreAllowed = ctx.payments.length === 0;
  for (const payment of ctx.payments) {
    const raw = (payment.raw ?? {}) as Record<string, unknown>;
    if (payment.status === "refunded" && raw.revoked_by_dispute === dispute.id) {
      if (await restorePaymentGrant(sb, payment, dispute.id, env)) {
        giftRestoreAllowed = true;
      }
    } else if (raw.dispute_won_restored === dispute.id) {
      // Redelivery after a restore that crashed mid-way: finish any
      // pending credits; gift restore below is transition-gated.
      giftRestoreAllowed = true;
      if (raw.restore_state === "pending") {
        await finishBimbucksMoves(sb, payment, "restore");
      }
    }
  }
  if (giftRestoreAllowed && ctx.sessionId) {
    await restoreGiftsForSession(sb, ctx.sessionId);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const rawEnv = new URL(req.url).searchParams.get("env");
  if (rawEnv !== "sandbox" && rawEnv !== "live") {
    return new Response(JSON.stringify({ received: true, ignored: "invalid env" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  // Sandbox events grant nothing unless this deployment is explicitly a
  // sandbox one (audit finding 21). Production leaves STRIPE_ENVIRONMENT
  // unset (live), so a test-card checkout can never mint an entitlement
  // even if a sandbox webhook endpoint is still registered.
  if (rawEnv === "sandbox" && Deno.env.get("STRIPE_ENVIRONMENT") !== "sandbox") {
    return new Response(JSON.stringify({ received: true, ignored: "sandbox disabled" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  const env: StripeEnv = rawEnv;
  let event: { type: string; created?: number; data: { object: any } };
  try {
    event = await verifyWebhook(req, env);
  } catch (e) {
    console.error("Webhook verification failed:", e);
    return new Response("Webhook error", { status: 400 });
  }
  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object, env);
        break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
        await handleSubscriptionUpsert(event.data.object, env, event.created);
        break;
      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object, env, event.created);
        break;
      case "charge.refunded":
        await handleChargeRefunded(event.data.object, env);
        break;
      case "charge.dispute.created":
        await handleDispute(event.data.object, env, "created");
        break;
      case "charge.dispute.closed":
        await handleDispute(event.data.object, env, "closed");
        break;
      default:
        console.log("Unhandled event:", event.type);
    }
    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (e) {
    // Non-2xx so Stripe redelivers: grant failures after payment must
    // retry, not be acknowledged and lost (audit #128).
    console.error("Webhook handler error:", e);
    return new Response("Webhook handler error", { status: 500 });
  }
});
