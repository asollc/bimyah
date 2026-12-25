// Custom Worker entry: TanStack Start handler plus the relay routes
// and the GameRoom Durable Object export (server-authoritative rooms,
// 2026-12-24). Cloudflare's documented pattern for TanStack Start.
import handler from "@tanstack/react-start/server-entry";
import { handleRelayRequest } from "./relay/handler";
import type { RelayEnv } from "./relay/GameRoom";

export { GameRoom } from "./relay/GameRoom";

export default {
  async fetch(request: Request, env: RelayEnv, ctx: unknown): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/relay/")) {
      return handleRelayRequest(request, env);
    }
    return (handler as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
      request,
      env,
      ctx,
    );
  },
};
