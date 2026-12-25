import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

// Direct email sending (Ronya's call, 2026-10-24): no queue.
// Every email is sent through Resend at the moment it is triggered
// (signup whitelist mail, game invites). The old design enqueued
// into pgmq and relied on a pg_cron-driven processor route to drain
// every 30 seconds; that pipeline died silently once (mail stopped
// 2026-09-07) and Ronya does not want a queue in the path at all.
// The pg_cron job and the processor route are retired, the queues
// are purged, and this helper is the only send path.
//
// The caller inserts the email_send_log row as "pending" first;
// this helper flips it to "sent" or "failed" for the same
// message_id, so the log stays truthful.

export type DirectEmailPayload = {
  message_id: string;
  to: string;
  from: string;
  subject: string;
  html: string;
  text: string;
  unsubscribe_token?: string;
  idempotency_key?: string;
  /** Who triggered the send (user id, or "whitelist-signup") and
      which template, for the cumulative caps below (audit M31). */
  actor_id?: string;
  template_name?: string;
};

/* Cumulative caps for the sole send path (audit M31). Generous for
   real play (a host inviting a full friends list a few times a day),
   hard stops for spam relays burning the sending domain. */
const DAY = 24 * 60 * 60;
async function withinEmailCaps(payload: DirectEmailPayload): Promise<boolean> {
  const template = payload.template_name ?? "unknown";
  const to = payload.to.trim().toLowerCase();
  // Narrowest buckets first, shared global bucket LAST (audit
  // 2026-12-18 #48): check_rate_limit records allowed attempts, so
  // checking global first let rejected sends burn the shared
  // 500/day cap and one user could block all mail.
  if (
    payload.actor_id &&
    !(await checkRateLimit(
      `email:pair:${template}:${payload.actor_id}:${to}`,
      5,
      DAY,
    ))
  ) {
    return false;
  }
  // The shared whitelist-signup actor is not a person (audit
  // 2026-12-25 #85): its 60/day bucket let 60 signups block the
  // welcome mail for everyone else. Per-recipient and global
  // caps still bound it.
  if (
    payload.actor_id &&
    payload.actor_id !== "whitelist-signup" &&
    !(await checkRateLimit(`email:actor:${template}:${payload.actor_id}`, 60, DAY))
  ) {
    return false;
  }
  if (!(await checkRateLimit(`email:to:${template}:${to}`, 20, DAY))) return false;
  if (!(await checkRateLimit("email:global", 500, DAY))) return false;
  return true;
}

/** Final consent recheck in the sole send path (audit 2026-12-18
    #80): callers check suppression while preparing the mail, but an
    unsubscribe completing during preparation must still stop the
    send. Fail-closed on read errors. */
async function consentStillValid(payload: DirectEmailPayload): Promise<boolean> {
  const to = payload.to.trim().toLowerCase();
  const { data: suppressed, error: suppressedErr } = await supabaseAdmin
    .from("suppressed_emails")
    .select("id")
    .eq("email", to)
    .maybeSingle();
  if (suppressedErr || suppressed) return false;
  if (payload.unsubscribe_token) {
    const { data: tokenRow, error: tokenErr } = await supabaseAdmin
      .from("email_unsubscribe_tokens")
      .select("used_at")
      .eq("token", payload.unsubscribe_token)
      .maybeSingle();
    if (tokenErr || !tokenRow || tokenRow.used_at) return false;
  }
  return true;
}

/** Header fields must never carry CR/LF from user-controlled names
    (audit L84), whatever the provider does with them. */
function stripHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

async function markLog(messageId: string, status: string, errorMessage?: string) {
  await supabaseAdmin
    .from("email_send_log")
    .update({ status, ...(errorMessage ? { error_message: errorMessage } : {}) })
    .eq("message_id", messageId)
    .eq("status", "pending");
}

export async function sendEmailDirect(
  payload: DirectEmailPayload,
): Promise<{ ok: boolean; error?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    await markLog(payload.message_id, "failed", "RESEND_API_KEY is not set");
    return { ok: false, error: "RESEND_API_KEY is not set" };
  }

  if (!(await consentStillValid(payload))) {
    await markLog(payload.message_id, "failed", "Recipient unsubscribed");
    return { ok: false, error: "Recipient unsubscribed" };
  }

  if (!(await withinEmailCaps(payload))) {
    await markLog(payload.message_id, "failed", "Email rate limit reached");
    return { ok: false, error: "Email rate limit reached" };
  }

  // Final consent recheck immediately before the send (audit
  // 2026-12-25 #86): the caps above take time, and an unsubscribe
  // completing during them must still stop this mail.
  if (!(await consentStillValid(payload))) {
    await markLog(payload.message_id, "failed", "Recipient unsubscribed");
    return { ok: false, error: "Recipient unsubscribed" };
  }

  const headers: Record<string, string> = {};
  if (payload.unsubscribe_token) {
    // RFC 8058 one-click POSTs to this exact URL (audit M32), so it
    // must be the POST handler at /email/unsubscribe, not the
    // confirmation page at /unsubscribe.
    headers["List-Unsubscribe"] =
      `<https://playbimyah.com/email/unsubscribe?token=${payload.unsubscribe_token}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(payload.idempotency_key
          ? { "Idempotency-Key": payload.idempotency_key }
          : {}),
      },
      body: JSON.stringify({
        from: stripHeader(payload.from),
        to: [stripHeader(payload.to)],
        subject: stripHeader(payload.subject),
        html: payload.html,
        text: payload.text,
        headers,
      }),
    });
    if (res.status >= 200 && res.status < 300) {
      await markLog(payload.message_id, "sent");
      return { ok: true };
    }
    const bodyText = await res.text();
    const error = `Resend HTTP ${res.status}: ${bodyText.slice(0, 300)}`;
    await markLog(payload.message_id, "failed", error);
    return { ok: false, error };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await markLog(payload.message_id, "failed", error);
    return { ok: false, error };
  }
}
