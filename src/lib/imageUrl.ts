/* Allowlist for peer/profile-supplied image URLs (audit L3/L74/L79).
   Cosmetic and avatar URLs can be written by their owner (or sent by
   a peer over realtime), so viewers' browsers must only auto-load
   them from hosts the app itself issues: Supabase storage, Discord
   and Google avatar CDNs, the GitHub asset mirror, and same-origin
   paths. Anything else renders as no image. */
const ALLOWED_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
  "lh3.googleusercontent.com",
  "raw.githubusercontent.com",
  "playbimyah.com",
]);

function supabaseHost(): string | null {
  try {
    const raw =
      (import.meta as { env?: Record<string, string | undefined> }).env
        ?.VITE_SUPABASE_URL ??
      (typeof process !== "undefined" ? process.env.SUPABASE_URL : undefined);
    return raw ? new URL(raw).hostname : null;
  } catch {
    return null;
  }
}

export function safeImageUrl(url: string | null | undefined): string | null {
  if (!url || url.length > 2048) return null;
  // Backslashes and ASCII control/whitespace characters are how a
  // same-origin-looking path turns protocol-relative in browser URL
  // parsing ("/\\attacker.example/x"), so reject them outright
  // (audit 2026-12-18 #81).
  if (/[\\\s\u0000-\u001f\u007f]/.test(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//")) {
    try {
      const parsed = new URL(url, "https://playbimyah.com");
      if (parsed.origin !== "https://playbimyah.com") return null;
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (ALLOWED_HOSTS.has(parsed.hostname)) return parsed.toString();
    // Pin Supabase storage to this app's own project host when the
    // configured URL is known, instead of admitting every tenant.
    const own = supabaseHost();
    if (own ? parsed.hostname === own : parsed.hostname.endsWith(".supabase.co")) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
