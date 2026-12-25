import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { paypalFetch } from "@/lib/server/paypal.server";
import { currentEntitlement } from "@/lib/server/entitlement.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

/** Live lifetime holders, admin comps excluded: the population the
    status endpoint reports and the quota must gate on (audit
    2026-12-18 #90). Returns null when the count cannot be read. */
async function liveLifetimeSold(): Promise<number | null> {
  const [{ data: lifeRows, error: lifeErr }, { data: adminRows }] =
    await Promise.all([
      supabaseAdmin
        .from("subscriptions")
        .select("user_id")
        .eq("plan", "lifetime")
        .eq("status", "active"),
      supabaseAdmin.from("user_roles").select("user_id").eq("role", "admin"),
    ]);
  if (lifeErr || !lifeRows) return null;
  const adminIds = new Set((adminRows ?? []).map((r) => r.user_id));
  return lifeRows.filter((r) => !adminIds.has(r.user_id)).length;
}

// Expose only the client id (publishable, safe in browser) to the SPA so it
// can mount PayPal Smart Buttons.
export const getPaypalClientConfig = createServerFn({ method: "GET" }).handler(
  async () => {
    return {
      clientId: process.env.PAYPAL_CLIENT_ID ?? "",
      env: (process.env.PAYPAL_ENV ?? "sandbox").toLowerCase(),
    };
  }
);

type BplusConfigRow = {
  lifetime_quota: number;
  lifetime_sold: number;
  lifetime_price_cents: number;
  monthly_price_cents: number;
  annual_price_cents: number;
};

// ---------- Public status (no auth required) ----------
export const getBplusStatus = createServerFn({ method: "GET" }).handler(
  async () => {
    const { data, error } = await supabaseAdmin
      .from("bplus_config")
      .select(
        "lifetime_quota, lifetime_sold, lifetime_price_cents, monthly_price_cents, annual_price_cents"
      )
      .eq("id", 1)
      .single<BplusConfigRow>();
    if (error || !data) {
      return {
        lifetime_remaining: 0,
        lifetime_quota: 100,
        lifetime_sold: 0,
        lifetime_price_cents: 500,
        monthly_price_cents: 200,
        annual_price_cents: 2000,
        preorder_open: false,
      };
    }
    // Sold = REAL active lifetime subscriptions, counted live (the
    // bplus_config counter was never incremented for gifted/granted
    // lifetimes and drifted to 0 while 7 members held lifetime - Ronya
    // 2026-10-25). Staff/admin comps do not consume founding spots.
    let sold = data.lifetime_sold;
    try {
      const [{ data: lifeRows }, { data: adminRows }] = await Promise.all([
        supabaseAdmin
          .from("subscriptions")
          .select("user_id")
          .eq("plan", "lifetime")
          .eq("status", "active"),
        supabaseAdmin.from("user_roles").select("user_id").eq("role", "admin"),
      ]);
      if (lifeRows) {
        const adminIds = new Set((adminRows ?? []).map((r) => r.user_id));
        sold = lifeRows.filter((r) => !adminIds.has(r.user_id)).length;
      }
    } catch {
      /* fall back to the config counter */
    }
    return {
      lifetime_quota: data.lifetime_quota,
      lifetime_sold: sold,
      lifetime_remaining: Math.max(data.lifetime_quota - sold, 0),
      lifetime_price_cents: data.lifetime_price_cents,
      monthly_price_cents: data.monthly_price_cents,
      annual_price_cents: data.annual_price_cents,
      preorder_open: sold < data.lifetime_quota,
    };
  }
);

// ---------- Authed: am I a B+ member? ----------
// Returns a safe "not plus" default for unauthenticated callers instead of
// throwing a 401 Response (which surfaces as "[object Response]" in the
// browser's global error handler and triggers the blank-screen detector).
export const getMyEntitlement = createServerFn({ method: "GET" }).handler(
  async () => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const { createClient } = await import("@supabase/supabase-js");

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
    const empty = {
      is_plus: false,
      plan: null as string | null,
      current_period_end: null as string | null,
      founding_member: false,
    };
    if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) return empty;

    const request = getRequest();
    const authHeader = request?.headers?.get("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) return empty;
    const token = authHeader.slice("Bearer ".length);
    if (!token) return empty;

    const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: claimsData, error: claimsErr } =
      await supabase.auth.getClaims(token);
    const userId = claimsData?.claims?.sub;
    if (claimsErr || !userId) return empty;

    const { data: subs } = await supabaseAdmin
      .from("subscriptions")
      .select("id, plan, status, current_period_end, created_at")
      .eq("user_id", userId)
      .eq("status", "active");
    // Period end is enforced here (audit M7): an active-status row past
    // its paid period no longer grants B+. Environment is deliberately
    // not filtered: legit rows carry the 'sandbox' column default.
    const sub = currentEntitlement(subs);
    const { data: founder } = await supabaseAdmin
      .from("founding_members")
      .select("user_id, granted_at")
      .eq("user_id", userId)
      .maybeSingle();
    return {
      is_plus: !!sub,
      plan: sub?.plan ?? null,
      current_period_end: sub?.current_period_end ?? null,
      founding_member: !!founder,
    };
  }
);

// ---------- Create the PayPal order for $5 lifetime ----------
export const createLifetimeOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId } = context;

    // Reject if user already has a current subscription. An expired
    // active-status row must not block buying lifetime.
    const { data: existing } = await supabaseAdmin
      .from("subscriptions")
      .select("id, plan, status, current_period_end")
      .eq("user_id", userId)
      .eq("status", "active");
    if (currentEntitlement(existing)) {
      throw new Error("You already have Bimyah!+");
    }

    // Read live price + remaining quota from DB.
    const { data: cfg } = await supabaseAdmin
      .from("bplus_config")
      .select("lifetime_quota, lifetime_sold, lifetime_price_cents")
      .eq("id", 1)
      .single<{
        lifetime_quota: number;
        lifetime_sold: number;
        lifetime_price_cents: number;
      }>();
    if (!cfg) throw new Error("Pricing unavailable");
    // Gate on the live holder count, not only the counter grants
    // never increment (audit 2026-12-18 #90).
    const liveSold = await liveLifetimeSold();
    if (Math.max(cfg.lifetime_sold, liveSold ?? 0) >= cfg.lifetime_quota) {
      throw new Error("Lifetime preorder is sold out");
    }

    const dollars = (cfg.lifetime_price_cents / 100).toFixed(2);

    const order = await paypalFetch<{ id: string; status: string }>(
      "/v2/checkout/orders",
      {
        method: "POST",
        json: {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `bplus_lifetime:${userId}`,
              description: "Bimyah!+ Lifetime (Founding Member)",
              custom_id: userId,
              amount: { currency_code: "USD", value: dollars },
            },
          ],
          application_context: {
            brand_name: "Bimyah!",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
          },
        },
      }
    );

    return { orderId: order.id };
  });

// ---------- Capture & grant entitlement ----------
const captureSchema = z.object({
  orderId: z.string().regex(/^[A-Za-z0-9_-]{5,64}$/),
});

export const captureLifetimeOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data) => captureSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const { orderId } = data;
    // Bound merchant-authenticated PayPal calls per caller
    // (audit 2026-12-18 #91).
    if (!(await checkRateLimit(`paypal-capture:${userId}`, 10, 3600))) {
      throw new Error("Too many payment attempts. Try again in a bit.");
    }

    // Recheck entitlement immediately before capturing (audit
    // 2026-12-25 #29): B+ gained by another route after this order
    // was created must not be charged a second time. The order is
    // simply never captured, so no refund is needed on this path.
    const { data: preExisting } = await supabaseAdmin
      .from("subscriptions")
      .select("id, plan, status, current_period_end")
      .eq("user_id", userId)
      .eq("status", "active");
    if (currentEntitlement(preExisting)) {
      throw new Error("You already have Bimyah!+");
    }

    type CaptureResp = {
      id: string;
      status: string;
      purchase_units: Array<{
        custom_id?: string;
        payments?: {
          captures?: Array<{
            id: string;
            status: string;
            amount: { value: string; currency_code: string };
          }>;
        };
      }>;
    };

    const cap = await paypalFetch<CaptureResp>(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
      { method: "POST", json: {} }
    );

    if (cap.status !== "COMPLETED") {
      throw new Error(`Capture not completed: ${cap.status}`);
    }

    const capture = cap.purchase_units?.[0]?.payments?.captures?.[0];
    if (!capture || capture.status !== "COMPLETED") {
      throw new Error("Missing completed capture");
    }
    // Orders we create always carry custom_id = buyer (audit L22): a
    // capture without it, or for another user, is not ours to grant on.
    const customId = cap.purchase_units?.[0]?.custom_id;
    if (customId !== userId) {
      throw new Error("Order user mismatch");
    }

    const amountCents = Math.round(parseFloat(capture.amount.value) * 100);
    const currency = capture.amount.currency_code;

    // Verify the captured amount is the configured lifetime price in USD
    // before granting (audit L22). The order is created server-side at
    // this price, so a mismatch means the capture is not the order we
    // priced; refund it rather than grant or keep the money.
    const { data: cfg } = await supabaseAdmin
      .from("bplus_config")
      .select("lifetime_price_cents, lifetime_quota")
      .eq("id", 1)
      .single<{ lifetime_price_cents: number; lifetime_quota: number }>();
    if (!cfg || currency !== "USD" || amountCents !== cfg.lifetime_price_cents) {
      try {
        await paypalFetch(
          `/v2/payments/captures/${encodeURIComponent(capture.id)}/refund`,
          { method: "POST", json: {} },
        );
      } catch (e) {
        console.error("Refund after amount mismatch failed:", e);
      }
      throw new Error("Payment amount did not match the lifetime price and was refunded.");
    }

    // Idempotency: if we've already recorded this capture, just return success.
    const { data: existingPayment } = await supabaseAdmin
      .from("payments")
      .select("id, status")
      .eq("paypal_capture_id", capture.id)
      .maybeSingle();

    if (existingPayment) {
      if (
        existingPayment.status === "refunded" ||
        existingPayment.status === "failed"
      ) {
        throw new Error("That payment was refunded and did not grant Bimyah!+.");
      }
      return { ok: true, alreadyRecorded: true };
    }
    // A refund webhook that landed before any payment row left a
    // tombstone (audit 2026-12-25 #39): never grant on it.
    const { data: refundTombstone } = await (supabaseAdmin as never as {
      from: (t: string) => {
        select: (c: string) => {
          eq: (c: string, v: string) => {
            limit: (n: number) => Promise<{ data: unknown[] | null }>;
          };
        };
      };
    })
      .from("paypal_refund_tombstones")
      .select("id")
      .eq("capture_id", capture.id)
      .limit(1);
    if (refundTombstone && refundTombstone.length > 0) {
      throw new Error("That payment was refunded and did not grant Bimyah!+.");
    }

    // Atomically claim a lifetime slot. The claim RPC only sees the
    // counter, so a live holder count at quota short-circuits into
    // the same sold-out refund path (audit 2026-12-18 #90); making
    // claim_lifetime_slot itself count live holders is the SQL fix.
    const liveSold = await liveLifetimeSold();
    const liveFull = liveSold !== null && liveSold >= cfg.lifetime_quota;
    const { data: claimed, error: claimErr } = liveFull
      ? { data: false, error: null }
      : await supabaseAdmin.rpc("claim_lifetime_slot");
    if (claimErr || !claimed) {
      // Sold out between order create + capture. Record the capture as
      // refunded BEFORE refunding (audit L100), so the delayed
      // PAYMENT.CAPTURE.COMPLETED webhook finds the row and cannot
      // resurrect a grant for money that went back.
      const { error: tombstoneErr } = await supabaseAdmin
        .from("payments")
        .insert({
          user_id: userId,
          amount_cents: amountCents,
          currency,
          plan: "lifetime" as const,
          status: "refunded" as const,
          paypal_order_id: orderId,
          paypal_capture_id: capture.id,
          raw: { sold_out_refund: true, capture: JSON.parse(JSON.stringify(cap)) },
        });
      // Checked tombstone (audit 2026-12-25 primitive): a unique
      // violation means the capture is already tombstoned, which
      // is the safe state. Any other failure is logged loudly;
      // the refund below still runs, and the webhook refuses to
      // grant on a refunded/failed row or refund tombstone.
      if (tombstoneErr && (tombstoneErr as { code?: string }).code !== "23505") {
        console.error(
          "Sold-out refund tombstone insert failed",
          capture.id,
          tombstoneErr.message,
        );
      }
      try {
        await paypalFetch(
          `/v2/payments/captures/${encodeURIComponent(capture.id)}/refund`,
          {
            method: "POST",
            json: {},
          },
        );
      } catch (e) {
        console.error("Refund after sold-out failed:", e);
      }
      throw new Error(
        "Lifetime preorder just sold out. Your payment has been refunded."
      );
    }

    // Record the payment first: with the unique index on
    // paypal_capture_id (security mediums migration) this insert is the
    // claim that stops a concurrent webhook delivery from granting a
    // second lifetime for the same capture (audit L90).
    const { data: paymentRow, error: paymentErr } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: userId,
        amount_cents: amountCents,
        currency,
        plan: "lifetime" as const,
        status: "completed" as const,
        paypal_order_id: orderId,
        paypal_capture_id: capture.id,
        raw: JSON.parse(JSON.stringify(cap)),
      })
      .select("id")
      .single();
    if (paymentErr || !paymentRow) {
      await supabaseAdmin.rpc("release_lifetime_slot");
      if ((paymentErr as { code?: string } | null)?.code === "23505") {
        return { ok: true, alreadyRecorded: true };
      }
      throw new Error("Failed to record payment");
    }

    // Create the active subscription row.
    const { data: subRow, error: subErr } = await supabaseAdmin
      .from("subscriptions")
      .insert({
        user_id: userId,
        plan: "lifetime",
        status: "active",
        source: "paypal",
        environment:
          (process.env.PAYPAL_ENV ?? "sandbox").toLowerCase() === "live"
            ? "live"
            : "sandbox",
      })
      .select("id")
      .single();
    if (subErr || !subRow) {
      // The capture already took the money (audit 2026-12-25 #29):
      // keep the payment row as a refunded tombstone so the delayed
      // webhook cannot resurrect a grant, release the slot, and
      // refund the capture instead of deleting the only record.
      await supabaseAdmin.rpc("release_lifetime_slot");
      await supabaseAdmin
        .from("payments")
        .update({ status: "refunded" as const })
        .eq("id", paymentRow.id);
      try {
        await paypalFetch(
          `/v2/payments/captures/${encodeURIComponent(capture.id)}/refund`,
          { method: "POST", json: {} },
        );
      } catch (e) {
        console.error("Refund after subscription insert failure failed:", e);
      }
      throw new Error(
        "That purchase could not be completed and has been refunded.",
      );
    }
    await supabaseAdmin
      .from("payments")
      .update({ subscription_id: subRow.id })
      .eq("id", paymentRow.id);

    // Founding member badge.
    await supabaseAdmin
      .from("founding_members")
      .insert({ user_id: userId })
      .select();

    return { ok: true, founding: true };
  });
