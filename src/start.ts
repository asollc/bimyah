import { createMiddleware, createStart } from "@tanstack/react-start";

/* Page documents must always revalidate. Without this, browsers (notably
   Chrome on Android) heuristically cache the HTML shell and phones keep
   showing an old build for hours after a deploy. Only HTML responses are
   touched; server-function calls and hashed assets pass through as-is. */
const htmlNoCache = createMiddleware({ type: "request" }).server(
  async ({ next }) => {
    const result = await next();
    const contentType = result.response.headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      result.response.headers.set("Cache-Control", "no-cache");
    }
    // Baseline hardening on every response. The frame-ancestors list
    // keeps the Discord Activity embed working while blocking other
    // sites from framing the app; a full script-src CSP is deferred
    // because Stripe/PayPal/Supabase origins need a careful rollout.
    const h = result.response.headers;
    if (!h.has("X-Content-Type-Options")) h.set("X-Content-Type-Options", "nosniff");
    if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "strict-origin-when-cross-origin");
    if (!h.has("Permissions-Policy")) {
      h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    }
    if (contentType.includes("text/html") && !h.has("Content-Security-Policy")) {
      h.set(
        "Content-Security-Policy",
        "frame-ancestors 'self' https://discord.com https://*.discord.com; base-uri 'self'; object-src 'none'",
      );
    }
    return result;
  },
);

export const startInstance = createStart(() => ({
  requestMiddleware: [htmlNoCache],
}));
