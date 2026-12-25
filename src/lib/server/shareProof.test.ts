import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSharePostUrl, verifySharePost } from "./shareProof.server";

// Fixture tests for audit decision 19. Fetch is faked; no real
// platform is contacted and no award path runs here.

type FakeResponse = {
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
};

function fakeFetch(
  handler: (url: string) => { status: number; body?: string; location?: string },
) {
  return async (url: string): Promise<FakeResponse> => {
    const r = handler(url);
    return {
      status: r.status,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "location" ? (r.location ?? null) : null,
      },
      text: async () => r.body ?? "",
    };
  };
}

test("only https allowlisted platform links parse", () => {
  assert.equal(parseSharePostUrl("http://x.com/a/status/1"), null);
  assert.equal(parseSharePostUrl("https://evil.example/post/1"), null);
  assert.equal(parseSharePostUrl("not a url"), null);
  const ok = parseSharePostUrl(
    "https://x.com/player/status/123?utm_source=share&s=20",
  );
  assert.equal(ok?.platform, "x");
  assert.equal(ok?.normalizedUrl, "https://x.com/player/status/123");
});

test("public post with Bimyah preview verifies", async () => {
  const result = await verifySharePost(
    "https://x.com/player/status/123",
    fakeFetch(() => ({
      status: 200,
      body: '<meta property="og:description" content="I just won a game of Bimyah! playbimyah.com">',
    })) as never,
  );
  assert.equal(result.status, "verified");
});

test("login wall goes to manual review, never an award", async () => {
  const result = await verifySharePost(
    "https://www.facebook.com/share/p/abc123/",
    fakeFetch(() => ({
      status: 200,
      body: "<title>Log in to Facebook</title>",
    })) as never,
  );
  assert.equal(result.status, "pending_review");
});

test("bot block goes to manual review", async () => {
  const result = await verifySharePost(
    "https://www.instagram.com/p/abc123/",
    fakeFetch(() => ({ status: 403, body: "blocked" })) as never,
  );
  assert.equal(result.status, "pending_review");
});

test("missing post is rejected", async () => {
  const result = await verifySharePost(
    "https://x.com/player/status/404",
    fakeFetch(() => ({ status: 404, body: "not found" })) as never,
  );
  assert.equal(result.status, "rejected");
});

test("public page with no Bimyah preview goes to manual review", async () => {
  const result = await verifySharePost(
    "https://www.tiktok.com/@player/video/123",
    fakeFetch(() => ({
      status: 200,
      body: '<meta property="og:description" content="my cat">',
    })) as never,
  );
  assert.equal(result.status, "pending_review");
});

test("redirect off the allowlist goes to manual review", async () => {
  const result = await verifySharePost(
    "https://fb.watch/abc123/",
    fakeFetch(() => ({
      status: 302,
      location: "https://evil.example/steal",
    })) as never,
  );
  assert.equal(result.status, "pending_review");
});

test("youtube oembed public video about Bimyah verifies", async () => {
  const result = await verifySharePost(
    "https://youtu.be/abc123",
    fakeFetch((url) => {
      assert.match(url, /youtube\.com\/oembed/);
      return {
        status: 200,
        body: JSON.stringify({ title: "Bimyah! win" }),
      };
    }) as never,
  );
  assert.equal(result.status, "verified");
});

test("youtube private video is rejected", async () => {
  const result = await verifySharePost(
    "https://youtu.be/abc123",
    fakeFetch(() => ({ status: 401, body: "" })) as never,
  );
  assert.equal(result.status, "rejected");
});

test("bluesky public post verifies through the public API", async () => {
  const result = await verifySharePost(
    "https://bsky.app/profile/player.bsky.social/post/abc123",
    fakeFetch((url) => {
      if (url.includes("resolveHandle")) {
        return { status: 200, body: JSON.stringify({ did: "did:plc:xyz" }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          thread: { post: { record: { text: "Won at Bimyah!" } } },
        }),
      };
    }) as never,
  );
  assert.equal(result.status, "verified");
});
