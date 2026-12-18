import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { paypalFetch } from "@/lib/server/paypal.server";

// PayPal webhook for lifetime captures and refunds.
// Configure in PayPal Developer Dashboard → your app → Webhooks:
//   URL: https://playbimyah.com/api/public/paypal-webhook
//   Events: PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.REFUNDED, PAYMENT.CAPTURE.DENIED
// Then save the resulting Webhook ID as the PAYPAL_WEBHOOK_ID secret.

export const Route = createFileRoute("/api/public/paypal-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const webhookId = process.env.PAYPAL_WEBHOOK_ID;
        const body = await request.text();

        // Hard-fail if the webhook ID is not configured. Skipping signature
        // verification would let an attacker forge PAYMENT.CAPTURE.COMPLETED
        // events and grant themselves a free lifetime subscription.
        if (!webhookId) {
          console.error("PAYPAL_WEBHOOK_ID is not configured — refusing to process webhook");
          return new Response("Webhook not configured", { status: 500 });
        }

        try {
          const verifyRes = await paypalFetch<{ verification_status: string }>(
            "/v1/notifications/verify-webhook-signature",
            {
              method: "POST",
              json: {
                auth_algo: request.headers.get("paypal-auth-algo"),
                cert_url: request.headers.get("paypal-cert-url"),
                transmission_id: request.headers.get("paypal-transmission-id"),
                transmission_sig: request.headers.get("paypal-transmission-sig"),
                transmission_time: request.headers.get("paypal-transmission-time"),
                webhook_id: webhookId,
                webhook_event: JSON.parse(body),
              },
            }
          );
          if (verifyRes.verification_status !== "SUCCESS") {
            return new Response("Invalid signature", { status: 401 });
          }
        } catch (e) {
          console.error("Webhook verify error:", e);
          return new Response("Verify failed", { status: 401 });
        }


        let event: {
          event_type?: string;
          resource?: {
            id?: string;
            custom_id?: string;
            amount?: { value?: string; currency_code?: string };
            supplementary_data?: {
              related_ids?: { order_id?: string; capture_id?: string };
            };
            links?: Array<{ rel?: string; href?: string }>;
          };
        };
        try {
          event = JSON.parse(body);
        } catch {
          return new Response("Bad JSON", { status: 400 });
        }

        const type = event.event_type ?? "";
        // For PAYMENT.CAPTURE.REFUNDED the resource is the refund object,
        // so resource.id is the refund id, not the capture id (audit
        // M37). The capture id rides in supplementary related_ids or in
        // the rel=up link (.../payments/captures/{capture_id}). For
        // COMPLETED and DENIED the resource is the capture itself.
        const upHref = event.resource?.links?.find((l) => l.rel === "up")?.href;
        const captureIdFromLink = upHref?.match(/\/captures\/([A-Za-z0-9_-]+)/)?.[1];
        const captureId =
          type === "PAYMENT.CAPTURE.REFUNDED"
            ? (event.resource?.supplementary_data?.related_ids?.capture_id ??
              captureIdFromLink)
            : event.resource?.id;

        if (type === "PAYMENT.CAPTURE.COMPLETED" && captureId) {
          // The /capture endpoint already handles this synchronously, but the
          // webhook is a safety net if the user closes the tab mid-capture.
          const { data: existing } = await supabaseAdmin
            .from("payments")
            .select("id")
            .eq("paypal_capture_id", captureId)
            .maybeSingle();

          if (!existing) {
            const userId = event.resource?.custom_id;
            const amount = event.resource?.amount;
            if (userId && amount?.value) {
              // Verify the captured amount is the configured lifetime
              // price in USD before granting (audit L22).
              const amountCents = Math.round(parseFloat(amount.value) * 100);
              const { data: cfg } = await supabaseAdmin
                .from("bplus_config")
                .select("lifetime_price_cents")
                .eq("id", 1)
                .single<{ lifetime_price_cents: number }>();
              if (
                !cfg ||
                (amount.currency_code ?? "USD") !== "USD" ||
                amountCents !== cfg.lifetime_price_cents
              ) {
                console.error(
                  "PayPal capture amount mismatch, not granting",
                  captureId,
                );
                return new Response("ok");
              }
              const { data: claimed } = await supabaseAdmin.rpc(
                "claim_lifetime_slot"
              );
              if (claimed) {
                // Payment row first: its unique paypal_capture_id is the
                // claim against a concurrent synchronous capture grant
                // for the same capture (audit L90).
                const { data: paymentRow, error: paymentErr } =
                  await supabaseAdmin
                    .from("payments")
                    .insert({
                      user_id: userId,
                      amount_cents: amountCents,
                      currency: amount.currency_code ?? "USD",
                      plan: "lifetime",
                      status: "completed",
                      paypal_order_id:
                        event.resource?.supplementary_data?.related_ids
                          ?.order_id ?? null,
                      paypal_capture_id: captureId,
                      raw: JSON.parse(JSON.stringify(event)),
                    })
                    .select("id")
                    .single();
                if (paymentErr || !paymentRow) {
                  await supabaseAdmin.rpc("release_lifetime_slot");
                  return new Response("ok");
                }
                const { data: subRow, error: subErr } = await supabaseAdmin
                  .from("subscriptions")
                  .insert({
                    user_id: userId,
                    plan: "lifetime",
                    status: "active",
                    source: "paypal",
                    environment:
                      (process.env.PAYPAL_ENV ?? "sandbox").toLowerCase() ===
                      "live"
                        ? "live"
                        : "sandbox",
                  })
                  .select("id")
                  .single();
                if (subErr || !subRow) {
                  await supabaseAdmin.rpc("release_lifetime_slot");
                  await supabaseAdmin
                    .from("payments")
                    .delete()
                    .eq("id", paymentRow.id);
                  return new Response("ok");
                }
                await supabaseAdmin
                  .from("payments")
                  .update({ subscription_id: subRow.id })
                  .eq("id", paymentRow.id);
                await supabaseAdmin
                  .from("founding_members")
                  .insert({ user_id: userId });
              }
            }
          }
          return new Response("ok");
        }

        if (
          (type === "PAYMENT.CAPTURE.REFUNDED" ||
            type === "PAYMENT.CAPTURE.DENIED") &&
          captureId
        ) {
          const { data: payment } = await supabaseAdmin
            .from("payments")
            .select("id, user_id, subscription_id, plan, status, amount_cents")
            .eq("paypal_capture_id", captureId)
            .maybeSingle();
          if (payment && payment.status !== "refunded") {
            // A partial refund does not downgrade, and must not mark the
            // payment refunded either, or a later full refund would be
            // skipped by the status check above.
            if (type === "PAYMENT.CAPTURE.REFUNDED") {
              const refundCents = event.resource?.amount?.value
                ? Math.round(parseFloat(event.resource.amount.value) * 100)
                : null;
              if (refundCents !== null && refundCents < payment.amount_cents) {
                return new Response("ok");
              }
            }
            await supabaseAdmin
              .from("payments")
              .update({
                status: type === "PAYMENT.CAPTURE.REFUNDED" ? "refunded" : "failed",
              })
              .eq("id", payment.id);
            // Per user spec: failed payment = immediate downgrade. The
            // status transition gates the slot release and founding
            // removal (audit L54) so duplicate events cannot release
            // twice or strip a member who holds another lifetime row.
            let flipped = false;
            if (payment.subscription_id) {
              const { data: rows } = await supabaseAdmin
                .from("subscriptions")
                .update({
                  status: "cancelled",
                  cancelled_at: new Date().toISOString(),
                })
                .eq("id", payment.subscription_id)
                .eq("status", "active")
                .select("id");
              flipped = !!(rows && rows.length);
              if (flipped) {
                await supabaseAdmin
                  .from("subscriptions")
                  .update({ revoked_at: new Date().toISOString() })
                  .eq("id", payment.subscription_id);
              }
            }
            if (flipped && payment.plan === "lifetime") {
              await supabaseAdmin.rpc("release_lifetime_slot");
              const { data: remaining } = await supabaseAdmin
                .from("subscriptions")
                .select("id")
                .eq("user_id", payment.user_id)
                .eq("plan", "lifetime")
                .eq("status", "active")
                .limit(1);
              if (!remaining || remaining.length === 0) {
                await supabaseAdmin
                  .from("founding_members")
                  .delete()
                  .eq("user_id", payment.user_id);
              }
            }
          }
          return new Response("ok");
        }

        return new Response("ignored");
      },
    },
  },
});
