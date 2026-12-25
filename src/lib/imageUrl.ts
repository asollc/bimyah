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
    // Pin the origin, not just the host (audit 2026-12-25 #153): a
    // non-443 port on an allowed host is a different service.
    if (parsed.port && parsed.port !== "443") return null;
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

/* Tighter pinning for owner-written profile images (audit
   2026-12-18 #148, 2026-12-25 #66/#71/#149): safeImageUrl allows
   any Discord CDN path, so a profile owner could host the file as
   a Discord attachment and collect every viewer's IP and timing,
   and viewers download the original file at avatar size. Here,
   Supabase URLs must be this app's own project, Discord URLs must
   be avatar/icon paths, and Discord/Google URLs are rewritten to
   a bounded thumbnail size. Supabase-hosted originals still need
   a server image transform to bound their size. */
export function pinnedImageUrl(url: string | null | undefined, maxDim = 256): string | null {
  const safe = safeImageUrl(url);
  if (!safe) return null;
  if (safe.startsWith("/")) return safe;
  try {
    const parsed = new URL(safe);
    if (parsed.hostname.endsWith(".supabase.co")) {
      const own = supabaseHost();
      return own && parsed.hostname === own ? safe : null;
    }
    if (parsed.hostname === "cdn.discordapp.com" || parsed.hostname === "media.discordapp.net") {
      if (!/^\/(avatars|embed\/avatars|icons)\//.test(parsed.pathname)) {
        return null;
      }
      const size = [64, 128, 256, 512].find((n) => n >= maxDim) ?? 512;
      parsed.searchParams.set("size", String(size));
      return parsed.toString();
    }
    if (parsed.hostname === "lh3.googleusercontent.com") {
      // Google avatar URLs take a trailing =s<px> size directive.
      parsed.pathname = /=[^/]*$/.test(parsed.pathname)
        ? parsed.pathname.replace(/=[^/]*$/, `=s${maxDim}-c`)
        : `${parsed.pathname}=s${maxDim}-c`;
      return parsed.toString();
    }
    return safe;
  } catch {
    return null;
  }
}
