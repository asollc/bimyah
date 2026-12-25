/* Durable rate limiting backed by public.rate_limit_events and the
   check_rate_limit RPC (migration 20261212033000). One bucket key per
   actor/action; the RPC records the attempt only when it is allowed.
   Server-only: uses the service-role client.

   Fail-closed on RPC error/throw (audit 2026-12-25 #92/#167): the
   rate_limit_events migration is confirmed live in production
   (verified 2026-12-25, rows present), so an erroring limiter must
   deny rather than silently disable every cap behind it. */
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  // Keys over the RPC's 200-char budget are hashed, never truncated:
  // truncation merged distinct long-email buckets into one (audit
  // 2026-12-18 #161).
  let bucketKey = key;
  if (key.length > 200) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(key),
    );
    bucketKey =
      "h:" +
      Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
  }
  try {
    const { data, error } = await supabaseAdmin.rpc("check_rate_limit" as never, {
      p_key: bucketKey,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    } as never);
    if (error) {
      console.error("rate limit check failed, denying", error.message);
      return false;
    }
    if (data === true) return true;
    if (data === false) return false;
    console.error("rate limit check returned no decision, denying");
    return false;
  } catch (e) {
    console.error("rate limit check threw, denying", e);
    return false;
  }
}
