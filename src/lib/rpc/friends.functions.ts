import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { notifyUsers } from "@/lib/server/pushNotify";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

const ONLINE_WINDOW_SECONDS = 90;

export type FriendUser = {
  id: string;
  display_name: string;
  avatar_url: string | null;
  online: boolean;
};

export type FriendshipRow = {
  id: string;
  status: "pending" | "accepted";
  direction: "incoming" | "outgoing";
  user: FriendUser;
  created_at: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadProfiles(supabase: any, ids: string[]) {
  if (ids.length === 0) return new Map<string, { id: string; display_name: string; avatar_url: string | null }>();
  const { data } = await supabase
    .from("profiles")
    .select("id, display_name, avatar_url")
    .in("id", ids);
  const map = new Map<string, { id: string; display_name: string; avatar_url: string | null }>();
  for (const p of (data ?? []) as Array<{ id: string; display_name: string; avatar_url: string | null }>) {
    map.set(p.id, p);
  }
  return map;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadPresence(supabase: any, ids: string[]) {
  const map = new Map<string, boolean>();
  if (ids.length === 0) return map;
  const { data } = await supabase
    .from("user_presence")
    .select("user_id, last_seen_at")
    .in("user_id", ids);
  const now = Date.now();
  const cutoff = now - ONLINE_WINDOW_SECONDS * 1000;
  for (const row of (data ?? []) as Array<{ user_id: string; last_seen_at: string }>) {
    const seen = new Date(row.last_seen_at).getTime();
    // A future last_seen_at (written directly, bypassing the
    // heartbeat) must not read as online forever.
    map.set(row.user_id, seen >= cutoff && seen <= now + 60_000);
  }
  return map;
}

export const heartbeatPresence = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const now = new Date();
    // Conditional write (audit 2026-12-25 #102): the 90 second
    // online window needs at most one write per 30 seconds, and
    // the freshness filter makes scripted heartbeats no-ops
    // instead of unbounded upserts.
    const staleBefore = new Date(now.getTime() - 30_000).toISOString();
    const { data: updated } = await supabase
      .from("user_presence")
      .update({ last_seen_at: now.toISOString(), updated_at: now.toISOString() })
      .eq("user_id", userId)
      .lt("last_seen_at", staleBefore)
      .select("user_id");
    if (!updated || updated.length === 0) {
      await supabase
        .from("user_presence")
        .upsert(
          { user_id: userId, last_seen_at: now.toISOString(), updated_at: now.toISOString() },
          { onConflict: "user_id", ignoreDuplicates: true },
        );
    }
    return { ok: true };
  });

export const listFriends = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { page?: number }) => ({ page: Math.max(1, d?.page ?? 1) }))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const pageSize = 10;
    const from = (data.page - 1) * pageSize;
    const to = from + pageSize - 1;

    const { data: rows, count } = await supabase
      .from("friendships")
      .select("id, requester_id, addressee_id, status, created_at", { count: "exact" })
      .eq("status", "accepted")
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`)
      .order("created_at", { ascending: false })
      .range(from, to);

    const list = (rows ?? []) as Array<{
      id: string;
      requester_id: string;
      addressee_id: string;
      status: "accepted";
      created_at: string;
    }>;
    const otherIds = list.map((r) => (r.requester_id === userId ? r.addressee_id : r.requester_id));
    const [profiles, presence] = await Promise.all([
      loadProfiles(supabase, otherIds),
      loadPresence(supabase, otherIds),
    ]);

    const friends: FriendshipRow[] = list.map((r) => {
      const otherId = r.requester_id === userId ? r.addressee_id : r.requester_id;
      const p = profiles.get(otherId);
      return {
        id: r.id,
        status: "accepted",
        direction: r.requester_id === userId ? "outgoing" : "incoming",
        created_at: r.created_at,
        user: {
          id: otherId,
          display_name: p?.display_name ?? "Unknown",
          avatar_url: p?.avatar_url ?? null,
          online: presence.get(otherId) ?? false,
        },
      };
    });

    return { friends, total: count ?? 0, pageSize };
  });

export const listPendingRequests = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data: rows } = await supabase
      .from("friendships")
      .select("id, requester_id, addressee_id, status, created_at")
      .eq("status", "pending")
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`)
      .order("created_at", { ascending: false });

    const list = (rows ?? []) as Array<{
      id: string;
      requester_id: string;
      addressee_id: string;
      status: "pending";
      created_at: string;
    }>;
    const otherIds = list.map((r) => (r.requester_id === userId ? r.addressee_id : r.requester_id));
    const [profiles, presence] = await Promise.all([
      loadProfiles(supabase, otherIds),
      loadPresence(supabase, otherIds),
    ]);

    const all: FriendshipRow[] = list.map((r) => {
      const incoming = r.addressee_id === userId;
      const otherId = incoming ? r.requester_id : r.addressee_id;
      const p = profiles.get(otherId);
      return {
        id: r.id,
        status: "pending",
        direction: incoming ? "incoming" : "outgoing",
        created_at: r.created_at,
        user: {
          id: otherId,
          display_name: p?.display_name ?? "Unknown",
          avatar_url: p?.avatar_url ?? null,
          online: presence.get(otherId) ?? false,
        },
      };
    });

    return {
      incoming: all.filter((r) => r.direction === "incoming"),
      outgoing: all.filter((r) => r.direction === "outgoing"),
    };
  });

/* Friend-request abuse guard (audit L33): per-sender quota plus a cap
   on pending outgoing requests, shared by both send paths. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function assertCanSendFriendRequest(supabase: any, userId: string) {
  if (!(await checkRateLimit(`friend-request:${userId}`, 20, 3600))) {
    throw new Error("Too many friend requests. Please wait a bit before sending more.");
  }
  const { count } = await supabase
    .from("friendships")
    .select("id", { count: "exact", head: true })
    .eq("requester_id", userId)
    .eq("status", "pending");
  if ((count ?? 0) >= 50) {
    throw new Error("You have too many pending friend requests. Wait for some to be answered first.");
  }
}

/* Decline tombstone check (audit 2026-12-25 #103), shared by both
   send paths. The database trigger enforces the same rule on
   direct inserts. A sender who once declined the target clears
   their own tombstone by choosing to send. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function assertNotDeclined(_supabase: any, userId: string, targetId: string) {
  const { data: tombstone } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
    .from("friend_declines")
    .select("blocker_id")
    .eq("blocker_id", targetId)
    .eq("blocked_id", userId)
    .maybeSingle();
  if (tombstone) {
    throw new Error("That player is not accepting friend requests.");
  }
  await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
    .from("friend_declines")
    .delete()
    .eq("blocker_id", userId)
    .eq("blocked_id", targetId);
}

export const sendFriendRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ displayName: z.string().min(1).max(32) }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const name = data.displayName.trim().replace(/^_+/, "");
    if (!name) throw new Error("Please enter a username.");
    await assertCanSendFriendRequest(supabase, userId);

    const { data: target } = await supabase
      .from("profiles")
      .select("id, display_name")
      .ilike("display_name", name.replace(/[\\%_*]/g, (c) => `\\${c}`))
      .maybeSingle();

    if (!target) throw new Error(`No player found with name "${name}".`);
    if ((target as { id: string }).id === userId) throw new Error("You can't add yourself.");

    const targetId = (target as { id: string }).id;
    await assertNotDeclined(supabase, userId, targetId);

    // Check existing in either direction
    const { data: existing } = await supabase
      .from("friendships")
      .select("id, status, requester_id, addressee_id")
      .or(
        `and(requester_id.eq.${userId},addressee_id.eq.${targetId}),and(requester_id.eq.${targetId},addressee_id.eq.${userId})`,
      )
      .maybeSingle();

    if (existing) {
      const e = existing as { status: string; requester_id: string };
      if (e.status === "accepted") throw new Error("You're already friends.");
      if (e.requester_id === userId) throw new Error("Friend request already sent.");
      throw new Error("This player already sent you a request — check pending.");
    }

    const { error } = await supabase
      .from("friendships")
      .insert({ requester_id: userId, addressee_id: targetId, status: "pending" });
    if (error) throw new Error(error.message);

    // Push the recipient (template: friend.request, Admin > Push > Alerts).
    // Best-effort: notifyUsers never throws, and no subscribed device is a
    // normal outcome. The deep link opens the profile Friends tab, where
    // the pending request waits with Accept / Decline.
    const { data: senderProfile } = await supabase
      .from("profiles")
      .select("display_name")
      .eq("id", userId)
      .maybeSingle();
    const senderName =
      (senderProfile as { display_name?: string } | null)?.display_name ?? "Someone";
    await notifyUsers([targetId], {
      key: "friend.request",
      vars: { sender: senderName },
      // Lands on Profile > Friends with the Pending requests section
      // scrolled into view and highlighted (see FriendsPanel).
      url: "/profile?tab=friends&focus=requests",
      tag: "bimyah-friend-request",
    });
    return { ok: true };
  });

export type FriendState =
  | "self"
  | "friends"
  | "pending_out"
  | "pending_in"
  | "none";

/** The signed-in player's relationship to one other player. Backs the
 *  friend button on the public profile. */
export const getFriendState = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ targetId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    if (data.targetId === userId) return { state: "self" as FriendState };
    const { data: existing } = await supabase
      .from("friendships")
      .select("status, requester_id")
      .or(
        `and(requester_id.eq.${userId},addressee_id.eq.${data.targetId}),and(requester_id.eq.${data.targetId},addressee_id.eq.${userId})`,
      )
      .maybeSingle();
    if (!existing) return { state: "none" as FriendState };
    const e = existing as { status: string; requester_id: string };
    if (e.status === "accepted") return { state: "friends" as FriendState };
    return {
      state: (e.requester_id === userId
        ? "pending_out"
        : "pending_in") as FriendState,
    };
  });

/** Send a friend request to a player by account id (the public
 *  profile's friend button). Same rules and push as the by-name
 *  sendFriendRequest: no self-adds, no duplicates either way. */
export const sendFriendRequestById = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ targetId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const targetId = data.targetId;
    if (targetId === userId) throw new Error("You can't add yourself.");
    await assertCanSendFriendRequest(supabase, userId);

    const { data: target } = await supabase
      .from("profiles")
      .select("id")
      .eq("id", targetId)
      .maybeSingle();
    if (!target) throw new Error("Player not found.");
    await assertNotDeclined(supabase, userId, targetId);

    const { data: existing } = await supabase
      .from("friendships")
      .select("id, status, requester_id, addressee_id")
      .or(
        `and(requester_id.eq.${userId},addressee_id.eq.${targetId}),and(requester_id.eq.${targetId},addressee_id.eq.${userId})`,
      )
      .maybeSingle();

    if (existing) {
      const e = existing as { status: string; requester_id: string };
      if (e.status === "accepted") throw new Error("You're already friends.");
      if (e.requester_id === userId) throw new Error("Friend request already sent.");
      throw new Error("This player already sent you a request — check pending.");
    }

    const { error } = await supabase
      .from("friendships")
      .insert({ requester_id: userId, addressee_id: targetId, status: "pending" });
    if (error) throw new Error(error.message);

    const { data: senderProfile } = await supabase
      .from("profiles")
      .select("display_name")
      .eq("id", userId)
      .maybeSingle();
    const senderName =
      (senderProfile as { display_name?: string } | null)?.display_name ?? "Someone";
    await notifyUsers([targetId], {
      key: "friend.request",
      vars: { sender: senderName },
      url: "/profile?tab=friends&focus=requests",
      tag: "bimyah-friend-request",
    });
    return { ok: true };
  });

export const acceptFriendRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ friendshipId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { error } = await supabase
      .from("friendships")
      .update({ status: "accepted" })
      .eq("id", data.friendshipId)
      .eq("addressee_id", userId)
      .eq("status", "pending");
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const removeFriendship = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ friendshipId: z.string().uuid() }).parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { data: row } = await supabase
      .from("friendships")
      .select("requester_id, addressee_id, status")
      .eq("id", data.friendshipId)
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`)
      .maybeSingle();
    const { error } = await supabase
      .from("friendships")
      .delete()
      .eq("id", data.friendshipId)
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`);
    if (error) throw new Error(error.message);
    // Declining a pending request, or unfriending, leaves a
    // tombstone (audit 2026-12-25 #103) so the other player
    // cannot immediately re-request and re-push. Cancelling your
    // own outgoing request does not.
    if (row) {
      const r = row as { requester_id: string; addressee_id: string; status: string };
      const otherId = r.requester_id === userId ? r.addressee_id : r.requester_id;
      const isDecline = r.status === "pending" && r.addressee_id === userId;
      if (isDecline || r.status === "accepted") {
        await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
          .from("friend_declines")
          .upsert(
            { blocker_id: userId, blocked_id: otherId },
            { onConflict: "blocker_id,blocked_id", ignoreDuplicates: true },
          );
      }
    }
    return { ok: true };
  });
