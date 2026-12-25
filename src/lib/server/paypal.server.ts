// PayPal REST helpers — server-only. Never import from client code.

const ENV = (process.env.PAYPAL_ENV ?? "sandbox").toLowerCase();
export const PAYPAL_BASE =
  ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

export const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID ?? "";
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET ?? "";

let cachedToken: { token: string; expiresAt: number } | null = null;

export async function getPaypalAccessToken(): Promise<string> {
  if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
    throw new Error("PayPal credentials missing on server");
  }
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return cachedToken.token;
  }
  const basic = Buffer.from(
    `${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`
  ).toString("base64");
  const res = await fetch(`${PAYPAL_BASE}/v1/oauth2/token`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`PayPal auth failed [${res.status}]: ${txt}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  return cachedToken.token;
}

// Build a PayPal API URL from a caller-supplied path without letting
// dot segments, fragments, or query strings redirect the merchant-
// authenticated request to a different endpoint (audit finding 18).
function paypalUrl(path: string): string {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.includes("#") ||
    path.includes("?") ||
    path.includes("\\") ||
    path.includes("//")
  ) {
    throw new Error(`Invalid PayPal path: ${path}`);
  }
  for (const segment of path.split("/")) {
    const decoded = (() => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })();
    if (decoded === "." || decoded === "..") {
      throw new Error(`Invalid PayPal path: ${path}`);
    }
  }
  const url = new URL(path, PAYPAL_BASE);
  if (
    url.origin !== PAYPAL_BASE ||
    !(url.pathname.startsWith("/v1/") || url.pathname.startsWith("/v2/"))
  ) {
    throw new Error(`Invalid PayPal path: ${path}`);
  }
  return url.toString();
}

export async function paypalFetch<T>(
  path: string,
  init: RequestInit & { json?: unknown } = {}
): Promise<T> {
  const url = paypalUrl(path);
  const token = await getPaypalAccessToken();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, {
    ...init,
    // Never hold a server request open on a slow upstream
    // (audit 2026-12-18 #91).
    signal: init.signal ?? AbortSignal.timeout(15_000),
    headers,
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`PayPal ${path} failed [${res.status}]: ${text}`);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}
