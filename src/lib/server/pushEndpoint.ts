/* Push endpoint allowlist (audit M12/M13/M20, SSRF).
   A web-push subscription endpoint is issued by the browser's push
   service, never chosen by the player. Only the known push services
   below may ever be stored or fetched, so a registered endpoint can
   never turn the server into a POST cannon aimed at arbitrary URLs.
   The same rule is enforced in the database by
   supabase/migrations/20261212033000_security_mediums_auth.sql. */

// Hosts: fcm.googleapis.com and android.googleapis.com (Chrome /
 // legacy GCM), web.push.apple.com (Safari),
 // *.push.services.mozilla.com (Firefox), *.notify.windows.com
 // (Edge / WNS). Path shapes are enforced per host below.

/** Canonical spelling of a push endpoint (audit 2026-12-25 #32):
    lowercase host, no default :443 port, dot segments resolved by
    the URL parser, percent-encoded token characters decoded, and
    the WNS query re-encoded one way. Lookup, uniqueness, storage,
    and deletion all use this form, so a variant spelling of the
    same device endpoint cannot slip past the cross-account guard.
    Returns null when the input is not a parseable https URL. */
export function canonicalPushEndpoint(raw: string): string | null {
  if (!raw || raw.length > 1000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  u.port = "";
  u.hostname = u.hostname.toLowerCase();
  u.hash = "";
  try {
    u.pathname = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (u.search) {
    const params = new URLSearchParams(u.search);
    const entries = [...params.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    u.search = new URLSearchParams(entries).toString();
  }
  return u.toString();
}

export function isAllowedPushEndpoint(raw: string): boolean {
  if (!raw || raw.length > 1000) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== "443") return false;
  if (u.hash) return false;
  const host = u.hostname.toLowerCase();
  // Path-shape validation (audit 2026-12-18 #110): host-only checks
  // let the server POST VAPID-signed requests to arbitrary paths on
  // push-service hosts. Only the subscription URL shapes the real
  // services issue are accepted; query strings are refused except
  // WNS, whose token rides in the query.
  const token = "[A-Za-z0-9_.:-]{10,}";
  if (host === "fcm.googleapis.com") {
    return !u.search && new RegExp(`^/fcm/send/${token}$`).test(u.pathname);
  }
  if (host === "android.googleapis.com") {
    return !u.search && new RegExp(`^/gcm/send/${token}$`).test(u.pathname);
  }
  if (host === "web.push.apple.com") {
    return !u.search && new RegExp(`^/${token}$`).test(u.pathname);
  }
  if (host.endsWith(".push.services.mozilla.com")) {
    return (
      !u.search && new RegExp(`^/wpush/v[12]/${token}$`).test(u.pathname)
    );
  }
  if (host.endsWith(".notify.windows.com")) {
    return /^\/w\/?$/.test(u.pathname) && /^\?token=[A-Za-z0-9%_\-:.+/=]+$/.test(u.search);
  }
  return false;
}

/** Max stored subscriptions per account. Real players have a phone
    and maybe a desktop; anything past this is send amplification. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
