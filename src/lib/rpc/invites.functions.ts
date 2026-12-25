import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { notifyUsers } from "@/lib/server/pushNotify";
import * as React from "react";
import { render } from "@react-email/components";
import { template as gameInviteTemplate } from "@/lib/email-templates/game-invite";
import { sendEmailDirect } from "@/lib/email/send-direct";
import { checkRateLimit } from "@/lib/server/rateLimit";

const SITE_NAME = "bimyahcards";
const FROM_DOMAIN = "playbimyah.com";

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const inviteFriendsToGame = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => {
    // Reject oversized arrays before zod walks every element
    // (audit 2026-12-18 #92).
    const ids = (d as { friendUserIds?: unknown })?.friendUserIds;
    if (Array.isArray(ids) && ids.length > 20) {
      throw new Error("Too many friends selected.");
    }
    return z
      .object({
        friendUserIds: z.array(z.string().uuid()).min(1).max(20),
        gameCode: z.string().regex(/^[A-Za-z0-9-]{1,16}$/),
        // Accepted for compatibility with older cached clients and
        // ignored: the join URL is built server-side (audit M5/M11).
        joinUrl: z.string().max(500).optional(),
      })
      .parse(d);
  })
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    const { friendUserIds, gameCode } = data;
    // Never render a client-supplied URL in mail from the trusted
    // domain (audit M5/M11): build the join link here.
    const joinUrl = `https://playbimyah.com/join/${encodeURIComponent(gameCode)}?invite=1`;

    // Per-caller invite cap (audit 2026-12-18 #99): the email caps
    // in send-direct bound mail, but push had no bound at all and
    // fake game codes cost the caller nothing.
    if (!(await checkRateLimit(`game-invite:${userId}`, 30, 3600))) {
      throw new Error("Too many game invites. Try again in a bit.");
    }
    // The caller must actually be in a live room with this code:
    // invites for invented games are spam with a trusted sender.
    const { data: membership } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from("game_room_members")
      .select("code")
      .eq("code", gameCode)
      .or(`account_id.eq.${userId},auth_uid.eq.${userId}`)
      .maybeSingle();
    if (!membership) {
      throw new Error("That game is not active.");
    }
    // The room itself must still be live (audit 2026-12-25 #106):
    // a membership row can outlive the room it belonged to.
    const { data: room } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from("game_rooms")
      .select("expires_at")
      .eq("code", gameCode)
      .maybeSingle();
    if (!room || new Date(room.expires_at).getTime() <= Date.now()) {
      throw new Error("That game is not active.");
    }

    // Inviter display name
    const { data: inviterProfile } = await supabase
      .from("profiles")
      .select("display_name")
      .eq("id", userId)
      .maybeSingle();
    const inviterName =
      (inviterProfile as { display_name?: string } | null)?.display_name ?? "A friend";

    // Verify friendships (accepted) — only allow inviting accepted friends
    const { data: friendships } = await supabase
      .from("friendships")
      .select("requester_id, addressee_id, status")
      .eq("status", "accepted")
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`);

    const friendSet = new Set<string>();
    for (const f of (friendships ?? []) as Array<{
      requester_id: string;
      addressee_id: string;
    }>) {
      const other = f.requester_id === userId ? f.addressee_id : f.requester_id;
      friendSet.add(other);
    }

    const allowedIds = [...new Set(friendUserIds)].filter((id) => friendSet.has(id));
    if (allowedIds.length === 0) {
      throw new Error("No valid friends selected.");
    }

    // Profiles for recipient names
    const { data: profiles } = await supabase
      .from("profiles")
      .select("id, display_name")
      .in("id", allowedIds);
    const nameById = new Map<string, string>();
    for (const p of (profiles ?? []) as Array<{ id: string; display_name: string }>) {
      nameById.set(p.id, p.display_name);
    }

    let sent = 0;
    const pushIds: string[] = [];
    const failures: string[] = [];

    for (const fid of allowedIds) {
      // Re-check the friendship right before sending (audit L36):
      // unfriending during a long send loop must stop later mail.
      const { data: stillFriends, error: friendErr } = await supabase
        .from("friendships")
        .select("status")
        .eq("status", "accepted")
        .or(
          `and(requester_id.eq.${userId},addressee_id.eq.${fid}),and(requester_id.eq.${fid},addressee_id.eq.${userId})`,
        )
        .maybeSingle();
      if (friendErr || !stillFriends) {
        failures.push(nameById.get(fid) ?? fid);
        continue;
      }
      // Per-pair cap across email and push (audit 2026-12-18 #99).
      if (!(await checkRateLimit(`game-invite-pair:${userId}:${fid}`, 10, 24 * 3600))) {
        failures.push(nameById.get(fid) ?? fid);
        continue;
      }
      // Per-recipient budget (audit 2026-12-25 #105): the call cap
      // alone allowed 30 calls x 20 recipients of push per hour.
      if (!(await checkRateLimit(`game-invite-recipients:${userId}`, 60, 3600))) {
        failures.push(nameById.get(fid) ?? fid);
        continue;
      }
      pushIds.push(fid);
      // Look up email via admin auth API
      const { data: userRes, error: userErr } = await supabaseAdmin.auth.admin.getUserById(fid);
      if (userErr || !userRes?.user?.email) {
        failures.push(nameById.get(fid) ?? fid);
        continue;
      }
      const recipientEmail = userRes.user.email;
      const recipientName = nameById.get(fid);

      // Suppression check, fail-closed (audit L37): a read error
      // must not turn into mail to an opted-out address.
      const { data: suppressed, error: suppressedErr } = await supabaseAdmin
        .from("suppressed_emails")
        .select("id")
        .eq("email", recipientEmail.toLowerCase())
        .maybeSingle();
      if (suppressedErr || suppressed) {
        failures.push(recipientName ?? fid);
        continue;
      }

      // Unsubscribe token (one per email)
      const normalizedEmail = recipientEmail.toLowerCase();
      let unsubscribeToken: string;
      const { data: existingToken } = await supabaseAdmin
        .from("email_unsubscribe_tokens")
        .select("token, used_at")
        .eq("email", normalizedEmail)
        .maybeSingle();
      if (existingToken && !(existingToken as { used_at: string | null }).used_at) {
        unsubscribeToken = (existingToken as { token: string }).token;
      } else if (!existingToken) {
        unsubscribeToken = randomToken();
        await supabaseAdmin
          .from("email_unsubscribe_tokens")
          .upsert(
            { token: unsubscribeToken, email: normalizedEmail },
            { onConflict: "email", ignoreDuplicates: true },
          );
        const { data: stored } = await supabaseAdmin
          .from("email_unsubscribe_tokens")
          .select("token")
          .eq("email", normalizedEmail)
          .maybeSingle();
        if (stored) unsubscribeToken = (stored as { token: string }).token;
      } else {
        failures.push(recipientName ?? fid);
        continue;
      }

      // Recipient still exists after the token mint (audit
      // 2026-12-25 #161): an account deleted mid-invite must not
      // leave a fresh unsubscribe token behind or receive mail.
      const { data: stillThere, error: stillErr } =
        await supabaseAdmin.auth.admin.getUserById(fid);
      if (stillErr || !stillThere?.user) {
        await supabaseAdmin
          .from("email_unsubscribe_tokens")
          .delete()
          .eq("email", normalizedEmail)
          .eq("token", unsubscribeToken);
        failures.push(recipientName ?? fid);
        continue;
      }

      const templateData = {
        inviterName,
        recipientName,
        joinUrl,
        gameCode,
      };
      const element = React.createElement(gameInviteTemplate.component, templateData);
      const html = await render(element);
      const plainText = await render(element, { plainText: true });
      const subject =
        typeof gameInviteTemplate.subject === "function"
          ? gameInviteTemplate.subject(templateData)
          : gameInviteTemplate.subject;

      const messageId = crypto.randomUUID();
      const idempotencyKey = `game-invite-${gameCode}-${userId}-${fid}`;

      await supabaseAdmin.from("email_send_log").insert({
        message_id: messageId,
        template_name: "game-invite",
        recipient_email: recipientEmail,
        status: "pending",
      });

      // Send immediately (no queue; Ronya's call, 2026-10-24).
      const sentRes = await sendEmailDirect({
        message_id: messageId,
        to: recipientEmail,
        from: `${SITE_NAME} <noreply@${FROM_DOMAIN}>`,
        subject,
        html,
        text: plainText,
        idempotency_key: idempotencyKey,
        unsubscribe_token: unsubscribeToken,
        actor_id: userId,
        template_name: "game-invite",
      });

      if (!sentRes.ok) {
        failures.push(recipientName ?? fid);
        continue;
      }

      sent += 1;
    }

    // Push every invited friend as well (template: game.invite, Admin >
    // Push > Alerts). Independent of the email outcome: a suppressed or
    // spam-foldered email can still be reached by push. Best-effort:
    // notifyUsers never throws. The deep link is the join page for this
    // exact game, so a tap lands the friend straight in the lobby.
    const joinPath = `/join/${encodeURIComponent(gameCode)}?invite=1`;
    // Friendship recheck at push time (audit 2026-12-18 #100):
    // pushIds was snapshotted during the email loop, and an
    // unfriend during that loop must stop the push too.
    const { data: currentFriends } = await supabase
      .from("friendships")
      .select("requester_id, addressee_id")
      .eq("status", "accepted")
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`);
    const currentFriendSet = new Set<string>();
    for (const f of (currentFriends ?? []) as Array<{
      requester_id: string;
      addressee_id: string;
    }>) {
      currentFriendSet.add(f.requester_id === userId ? f.addressee_id : f.requester_id);
    }
    const push = await notifyUsers(
      pushIds.filter((id) => currentFriendSet.has(id)),
      {
      key: "game.invite",
      vars: { inviter: inviterName, code: gameCode },
      url: joinPath,
        tag: `bimyah-game-invite-${gameCode}`,
      },
    );

    return { sent, failed: failures, pushed: push.sent };
  });
