// Share post proof (audit decision 19, 2026-12-24).
//
// Ronya's rule, verbatim: "Require users to post their shared post
// links, and automatically verify those links are public before
// awards are given".
//
// A submitted link earns the 50 Bimbit screenshot share award only
// when this module verifies, server-side and unauthenticated, that
// the post is public and is about Bimyah. Platforms whose public
// pages cannot be verified automatically (login walls, bot blocks,
// JS-only rendering) fail to manual review: the claim is recorded
// as pending_review and no award is given until an admin approves
// it in the Shares tab. A link that is private, deleted, or not
// about Bimyah is rejected and earns nothing.
//
// SSRF bounds: https only, an allowlist of social platform hosts,
// redirects followed manually and only to allowlisted hosts, a
// short timeout, and a capped response body.

export type ShareProofStatus = "verified" | "pending_review" | "rejected";

export type ShareProofResult = {
  status: ShareProofStatus;
  platform: string;
  normalizedUrl: string;
  reason: string;
};

const PLATFORM_HOSTS: Array<{ platform: string; hosts: string[] }> = [
  { platform: "facebook", hosts: ["facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch"] },
  { platform: "instagram", hosts: ["instagram.com", "www.instagram.com"] },
  { platform: "x", hosts: ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"] },
  { platform: "tiktok", hosts: ["tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"] },
  { platform: "youtube", hosts: ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"] },
  { platform: "threads", hosts: ["threads.net", "www.threads.net", "threads.com", "www.threads.com"] },
  { platform: "bluesky", hosts: ["bsky.app", "www.bsky.app"] },
  { platform: "reddit", hosts: ["reddit.com", "www.reddit.com", "old.reddit.com", "redd.it"] },
  { platform: "linkedin", hosts: ["linkedin.com", "www.linkedin.com"] },
  { platform: "telegram", hosts: ["t.me", "telegram.me"] },
];

function platformForHost(host: string): string | null {
  const h = host.toLowerCase();
  for (const entry of PLATFORM_HOSTS) {
    if (entry.hosts.includes(h)) return entry.platform;
  }
  return null;
}

/** Parse and normalize a submitted post link, or return null when
 *  it is not an https link on an allowlisted platform host. */
export function parseSharePostUrl(
  raw: string,
): { url: URL; platform: string; normalizedUrl: string } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  // Non-443 ports are never a public post link (audit 2026-12-25
  // #117): clearing the port silently retargeted the fetch.
  if (url.port && url.port !== "443") return null;
  const platform = platformForHost(url.hostname);
  if (!platform) return null;
  url.hash = "";
  url.port = "";
  // Canonical form is the one-award-per-post key (audit 2026-12-25
  // #33): host variants collapse to the platform's main host, the
  // trailing slash goes, and every query parameter that does not
  // identify the post is dropped, so ?x=1 / ?x=2 spellings of one
  // post are the same claim row.
  const CANONICAL_HOST: Record<string, string> = {
    facebook: "www.facebook.com",
    instagram: "www.instagram.com",
    x: "x.com",
    tiktok: "www.tiktok.com",
    youtube: "www.youtube.com",
    threads: "www.threads.net",
    bluesky: "bsky.app",
    reddit: "www.reddit.com",
    linkedin: "www.linkedin.com",
    telegram: "t.me",
  };
  const IDENTIFYING_PARAMS: Record<string, string[]> = {
    youtube: ["v"],
    facebook: ["story_fbid", "fbid", "id", "v"],
  };
  // Short-link hosts identify the post by their path token; keep
  // them as-is until the redirect resolves to the canonical post.
  const SHORT_HOSTS = new Set(["fb.watch", "vm.tiktok.com", "vt.tiktok.com", "youtu.be", "www.youtu.be", "redd.it"]);
  if (!SHORT_HOSTS.has(url.hostname.toLowerCase())) {
    url.hostname = CANONICAL_HOST[platform] ?? url.hostname.toLowerCase();
  }
  const keep = new Set(IDENTIFYING_PARAMS[platform] ?? []);
  for (const key of [...url.searchParams.keys()]) {
    if (!keep.has(key)) url.searchParams.delete(key);
  }
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.slice(0, -1);
  }
  return { url, platform, normalizedUrl: url.toString() };
}

const LOGIN_WALL_MARKERS = [
  "log in to facebook",
  "log in to instagram",
  "login • instagram",
  "you must log in",
  "sign in to continue",
  "this content isn't available",
  "this content is not available",
  "page not found",
  "post not found",
  "video unavailable",
  "this video is private",
  "this account is private",
  "account is private",
  "protected tweets",
  "these tweets are protected",
];

function looksAboutBimyah(text: string): boolean {
  return /bimyah/i.test(text) || /playbimyah\.com/i.test(text);
}

type FetchFn = (
  url: string,
  init: {
    headers: Record<string, string>;
    redirect: "manual";
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { get: (name: string) => string | null };
  body?: ReadableStream<Uint8Array> | null;
  text: () => Promise<string>;
}>;

/** Read at most MAX_BODY_CHARS, streaming (audit 2026-12-25
 *  primitive): buffering the whole body before slicing let a
 *  hostile platform page exhaust worker memory. */
async function readCapped(res: {
  body?: ReadableStream<Uint8Array> | null;
  text: () => Promise<string>;
}): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, MAX_BODY_CHARS);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      if (out.length >= MAX_BODY_CHARS) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return out.slice(0, MAX_BODY_CHARS);
}

const MAX_REDIRECTS = 4;
const MAX_BODY_CHARS = 512_000;

/** Fetch an allowlisted URL, following redirects only while every
 *  hop stays https on an allowlisted host. Returns null on any
 *  network failure or off-allowlist redirect. */
async function fetchAllowlisted(
  start: URL,
  fetchFn: FetchFn,
): Promise<{ status: number; body: string; finalUrl: URL } | null> {
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Awaited<ReturnType<FetchFn>>;
    try {
      res = await fetchFn(current.toString(), {
        headers: {
          // Crawler user agent: public posts serve their Open Graph
          // preview to crawlers, which is exactly the public proof
          // being checked.
          "user-agent":
            "facebookexternalhit/1.1 (+https://playbimyah.com)",
          accept: "text/html,application/xhtml+xml",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { status: res.status, body: "", finalUrl: current };
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return null;
      }
      if (
        next.protocol !== "https:" ||
        next.username ||
        next.password ||
        (next.port && next.port !== "443") ||
        !platformForHost(next.hostname)
      ) {
        return null;
      }
      current = next;
      continue;
    }
    let body = "";
    try {
      body = await readCapped(res);
    } catch {
      body = "";
    }
    return { status: res.status, body, finalUrl: current };
  }
  return null;
}

/** YouTube oEmbed answers only for public, embeddable videos, and
 *  returns the title, which must be about Bimyah. */
async function verifyYouTube(
  url: URL,
  fetchFn: FetchFn,
): Promise<ShareProofStatus> {
  const oembed = new URL("https://www.youtube.com/oembed");
  oembed.searchParams.set("url", url.toString());
  oembed.searchParams.set("format", "json");
  try {
    const res = await fetchFn(oembed.toString(), {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return "rejected";
    }
    if (res.status !== 200) return "pending_review";
    const body = await readCapped(res);
    return looksAboutBimyah(body) ? "verified" : "rejected";
  } catch {
    return "pending_review";
  }
}

/** Bluesky posts are readable through the public AppView API with
 *  no auth. A post that resolves there is public by construction. */
async function verifyBluesky(
  url: URL,
  fetchFn: FetchFn,
): Promise<ShareProofStatus> {
  const match = url.pathname.match(/^\/profile\/([^/]+)\/post\/([^/]+)/);
  if (!match) return "pending_review";
  const [, handle, rkey] = match;
  try {
    let did = handle;
    if (!handle.startsWith("did:")) {
      const resolve = await fetchFn(
        `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
        {
          headers: { accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (resolve.status !== 200) return "pending_review";
      const resolved = JSON.parse(await readCapped(resolve)) as { did?: string };
      if (!resolved.did) return "pending_review";
      did = resolved.did;
    }
    const thread = await fetchFn(
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(`at://${did}/app.bsky.feed.post/${rkey}`)}&depth=0`,
      {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (thread.status === 400 || thread.status === 404) return "rejected";
    if (thread.status !== 200) return "pending_review";
    const body = await readCapped(thread);
    return looksAboutBimyah(body) ? "verified" : "rejected";
  } catch {
    return "pending_review";
  }
}

/** Verify a submitted share post link is public and about Bimyah.
 *  Never throws; anything ambiguous is pending_review, never an
 *  award. */
export async function verifySharePost(
  rawUrl: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
): Promise<ShareProofResult> {
  const parsed = parseSharePostUrl(rawUrl);
  if (!parsed) {
    return {
      status: "rejected",
      platform: "unknown",
      normalizedUrl: rawUrl.trim().slice(0, 500),
      reason:
        "That link is not a public post link on a supported platform. Paste the link to your public post.",
    };
  }
  const { url, platform } = parsed;
  let normalizedUrl = parsed.normalizedUrl;
  const done = (status: ShareProofStatus, reason: string): ShareProofResult => ({
    status,
    platform,
    normalizedUrl,
    reason,
  });

  if (platform === "youtube") {
    const status = await verifyYouTube(url, fetchFn);
    return done(
      status,
      status === "verified"
        ? "Verified public."
        : status === "rejected"
          ? "That video is not public, or it is not about Bimyah."
          : "We could not verify that link automatically, so it is waiting for manual review.",
    );
  }
  if (platform === "bluesky") {
    const status = await verifyBluesky(url, fetchFn);
    return done(
      status,
      status === "verified"
        ? "Verified public."
        : status === "rejected"
          ? "That post is not public, or it is not about Bimyah."
          : "We could not verify that link automatically, so it is waiting for manual review.",
    );
  }

  const fetched = await fetchAllowlisted(url, fetchFn);
  if (fetched) {
    // A short link that redirected to the canonical post dedupes
    // against that post, not against the short spelling.
    const finalParsed = parseSharePostUrl(fetched.finalUrl.toString());
    if (finalParsed && finalParsed.platform === platform) {
      normalizedUrl = finalParsed.normalizedUrl;
    }
  }
  if (!fetched) {
    return done(
      "pending_review",
      "We could not verify that link automatically, so it is waiting for manual review.",
    );
  }
  if (fetched.status === 404 || fetched.status === 410) {
    return done("rejected", "That post could not be found. It may be private or removed.");
  }
  if (fetched.status !== 200) {
    // Bot blocks and rate limits say nothing about whether the
    // post is public. Manual review decides.
    return done(
      "pending_review",
      "We could not verify that link automatically, so it is waiting for manual review.",
    );
  }
  const body = fetched.body;
  const lower = body.toLowerCase();
  const loginWall = LOGIN_WALL_MARKERS.some((m) => lower.includes(m));
  if (looksAboutBimyah(body) && !loginWall) {
    return done("verified", "Verified public.");
  }
  if (loginWall && !looksAboutBimyah(body)) {
    return done(
      "pending_review",
      "That platform would not show us the post, so it is waiting for manual review.",
    );
  }
  if (!looksAboutBimyah(body)) {
    // A public page with no Bimyah in its preview is either the
    // wrong link or a JS-rendered post whose preview carries no
    // text. Manual review can tell; an automatic award cannot.
    return done(
      "pending_review",
      "We could not confirm that post is about Bimyah, so it is waiting for manual review.",
    );
  }
  return done(
    "pending_review",
    "We could not verify that link automatically, so it is waiting for manual review.",
  );
}
