// POST /api/discord/exchange
// Exchanges a Discord OAuth code (from the Embedded App SDK authorize flow)
// for a Bimyah Supabase session. This is where Discord identity linking
// happens: the Discord user is matched to their existing Bimyah player
// record via the verified discord_links table or app_metadata.discord_id
// (both server-written only; user_metadata is user-writable and is never
// trusted for identity, audit findings 19/20), or a new record is created.
// The synthetic discord-<id>@players.bimyah.local email is NOT an identity
// proof (2026-12-18 audit #7/#8/#11): it survives unlink, so matching it
// resurrected revoked bindings, and a self-registered account carrying
// that address would be handed to whoever holds the Discord id. Only a
// live server-written binding resolves to an existing account; anything
// else gets a fresh account (rotated synthetic email on collision).
// The Discord client secret never leaves the server.
import { createClient } from "@supabase/supabase-js";
import { createFileRoute } from "@tanstack/react-router";
import { checkRateLimit } from "@/lib/server/rateLimit";

const DISCORD_API = "https://discord.com/api/v10";

export const Route = createFileRoute("/api/discord/exchange")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const clientId = process.env.DISCORD_CLIENT_ID;
        const clientSecret = process.env.DISCORD_CLIENT_SECRET;
        const supabaseUrl = process.env.SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!clientId || !clientSecret || !supabaseUrl || !serviceKey) {
          return Response.json({ error: "Server configuration error" }, { status: 500 });
        }

        let code: string;
        try {
          const body = await request.json();
          code = String(body.code ?? "");
        } catch {
          return Response.json({ error: "Invalid JSON" }, { status: 400 });
        }
        if (!code) return Response.json({ error: "Missing code" }, { status: 400 });

        // Per-IP cap (#120): each call can force account lookups and
        // session minting. Keyed only on cf-connecting-ip, never a
        // caller-supplied forwarded header.
        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        if (!(await checkRateLimit(`discord-exchange:${ip}`, 30, 3600))) {
          return Response.json({ error: "Too many requests" }, { status: 429 });
        }

        // 1. Exchange the code for a Discord access token (server-side only).
        let discordToken: string;
        try {
          const tokenRes = await fetch(`${DISCORD_API}/oauth2/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: clientId,
              client_secret: clientSecret,
              grant_type: "authorization_code",
              code,
            }),
          });
          const tokenData = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
          if (!tokenRes.ok || !tokenData.access_token) {
            return Response.json({ error: "Discord authorization failed" }, { status: 401 });
          }
          discordToken = tokenData.access_token;
        } catch {
          return Response.json({ error: "Discord authorization failed" }, { status: 502 });
        }

        // 2. Fetch the Discord user.
        let discordUser: {
          id: string;
          username: string;
          global_name?: string | null;
          avatar?: string | null;
        };
        try {
          const meRes = await fetch(`${DISCORD_API}/users/@me`, {
            headers: { authorization: `Bearer ${discordToken}` },
          });
          if (!meRes.ok)
            return Response.json({ error: "Discord authorization failed" }, { status: 401 });
          discordUser = await meRes.json();
        } catch {
          return Response.json({ error: "Discord user lookup failed" }, { status: 502 });
        }
        const discordId = String(discordUser.id);
        const displayName = (discordUser.global_name || discordUser.username || "Player").slice(
          0,
          14,
        );
        const avatarUrl = discordUser.avatar
          ? `https://cdn.discordapp.com/avatars/${discordId}/${discordUser.avatar}.png`
          : null;

        const admin = createClient(supabaseUrl, serviceKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });

        // 3. Find the existing Bimyah player linked to this Discord id.
        // Verified bindings only: discord_links first, then
        // app_metadata.discord_id. Never user_metadata (user-writable).
        let authUserId: string | null = null;
        let authEmail: string | null = null;
        let existingAppMetadata: Record<string, unknown> = {};
        // How the account was resolved, so the binding can be re-verified
        // before a session is minted (#115: an unlink or relink landing
        // mid-exchange must win over this request).
        let resolvedVia: "link" | "metadata" | null = null;
        try {
          const { data: link } = await admin
            .from("discord_links")
            .select("bimyah_user_id")
            .eq("discord_user_id", discordId)
            .maybeSingle();
          if (link?.bimyah_user_id) {
            const { data: linked, error: linkedErr } =
              await admin.auth.admin.getUserById(link.bimyah_user_id);
            if (linkedErr) throw linkedErr;
            if (linked.user) {
              authUserId = linked.user.id;
              authEmail = linked.user.email ?? null;
              existingAppMetadata =
                (linked.user.app_metadata as Record<string, unknown> | null) ?? {};
              resolvedVia = "link";
            }
          }
          if (!authUserId) {
            // Indexed app_metadata lookup (#120): the RPC resolves the
            // binding in one query instead of paging the whole user
            // list, and has no 10000-user cap. Until its migration
            // lands the RPC errors and the capped scan below runs.
            try {
              const { data: bound, error: boundErr } = await admin.rpc(
                "lookup_discord_metadata_binding" as never,
                { p_discord_id: discordId } as never,
              );
              const row = (
                bound as Array<{ id: string; email: string | null }> | null
              )?.[0];
              if (!boundErr && row?.id) {
                const { data: boundUser, error: boundUserErr } =
                  await admin.auth.admin.getUserById(row.id);
                if (!boundUserErr && boundUser.user) {
                  authUserId = boundUser.user.id;
                  authEmail = boundUser.user.email ?? row.email;
                  existingAppMetadata =
                    (boundUser.user.app_metadata as Record<string, unknown> | null) ??
                    {};
                  resolvedVia = "metadata";
                }
              }
            } catch {
              /* fall through to the scan */
            }
          }
          if (!authUserId) {
            let page = 1;
            for (;;) {
              const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
              if (error) throw error;
              // app_metadata only. The synthetic-email legacy match that
              // used to live here is removed (#7/#8/#11): unlink does not
              // change that email, so it silently re-bound revoked Discord
              // identities, and it cannot distinguish a server-created
              // account from a self-registered one with the same address.
              const match = data.users.find(
                (u) =>
                  (u.app_metadata as unknown as { discord_id?: string } | null)?.discord_id ===
                    discordId,
              );
              if (match) {
                authUserId = match.id;
                authEmail = match.email ?? null;
                existingAppMetadata =
                  (match.app_metadata as Record<string, unknown> | null) ?? {};
                resolvedVia = "metadata";
                break;
              }
              if (data.users.length < 200) break;
              page += 1;
              if (page > 50) break; // safety cap
            }
          }
        } catch {
          return Response.json({ error: "Account lookup failed" }, { status: 500 });
        }

        // 4. Create the player record on first Discord sign-in. The
        // handle_new_user trigger builds the profile row from user_metadata,
        // so display name + avatar land in the same profiles table the web
        // game uses. One shared record across both builds.
        const wasExisting = authUserId !== null;
        if (!authUserId) {
          // No live binding. The plain synthetic email may already be
          // taken by an unlinked Discord-created account, a dormant
          // pre-binding account, or a self-registered pre-hijack attempt
          // (#11); none of those may be handed to this Discord identity,
          // and none may lock it out either. On collision, mint a fresh
          // account under a rotated synthetic address; the binding
          // written below is what resolves future sign-ins.
          const candidates = [
            `discord-${discordId}@players.bimyah.local`,
            `discord-${discordId}-${crypto.randomUUID()}@players.bimyah.local`,
          ];
          let createdUser: { id: string } | null = null;
          for (const email of candidates) {
            const { data: created, error: createErr } =
              await admin.auth.admin.createUser({
                email,
                email_confirm: true,
                // Identity binding lives in app_metadata (server-only),
                // never user_metadata. Display fields stay in
                // user_metadata for the handle_new_user profile trigger.
                app_metadata: { discord_id: discordId, discord_created: true },
                user_metadata: {
                  discord_username: discordUser.username,
                  display_name: displayName,
                  avatar_url: avatarUrl,
                  signup_source: "discord",
                },
              });
            if (!createErr && created.user) {
              createdUser = created.user;
              authEmail = email;
              break;
            }
          }
          if (!createdUser) {
            return Response.json({ error: "Account creation failed" }, { status: 500 });
          }
          authUserId = createdUser.id;
        }
        // Orphan cleanup (audit 2026-12-25 #135): an account this
        // request created must not survive an abort below, or the
        // synthetic address stays claimed by a dead account.
        const cleanupOrphan = async () => {
          if (!wasExisting && authUserId) {
            await admin.auth.admin.deleteUser(authUserId).catch(() => {});
          }
        };

        // Re-verify the binding this request resolved through, right
        // before writing it back and again before minting (#115). An
        // unlink deletes the link row and clears app_metadata; a relink
        // points one of them at a different account. Either must abort
        // this exchange instead of being overwritten by it. Returns
        // false when the binding no longer names this account.
        const bindingStillHeld = async (): Promise<boolean> => {
          if (!wasExisting) return true;
          try {
            const { data: linkNow } = await admin
              .from("discord_links")
              .select("bimyah_user_id")
              .eq("discord_user_id", discordId)
              .maybeSingle();
            if (linkNow?.bimyah_user_id) {
              return linkNow.bimyah_user_id === authUserId;
            }
            if (resolvedVia === "link") return false; // unlinked mid-exchange
            const { data: userNow, error: userErr } =
              await admin.auth.admin.getUserById(authUserId as string);
            if (userErr || !userNow.user) return false;
            const metaNow = (
              userNow.user.app_metadata as unknown as { discord_id?: string } | null
            )?.discord_id;
            return metaNow === discordId;
          } catch {
            return false;
          }
        };
        if (!(await bindingStillHeld())) {
          await cleanupOrphan();
          return Response.json({ error: "Discord link changed" }, { status: 409 });
        }

        // Record/refresh the verified binding in both stores. The link
        // write is insert-only (ignoreDuplicates): it must never steal
        // the Discord id from a different Bimyah account that linked it
        // in the meantime (#115). If the row now names another account,
        // that relink wins and this exchange aborts. A conflict on
        // bimyah_user_id (this account linked to a different Discord id)
        // stays best-effort; app_metadata still resolves next time.
        try {
          await admin.from("discord_links").upsert(
            {
              discord_user_id: discordId,
              discord_username: discordUser.username,
              bimyah_user_id: authUserId,
            },
            { onConflict: "discord_user_id", ignoreDuplicates: true },
          );
          const { data: linkAfter } = await admin
            .from("discord_links")
            .select("bimyah_user_id")
            .eq("discord_user_id", discordId)
            .maybeSingle();
          if (linkAfter?.bimyah_user_id && linkAfter.bimyah_user_id !== authUserId) {
            await cleanupOrphan();
          return Response.json({ error: "Discord link changed" }, { status: 409 });
          }
          // Never overwrite an app_metadata binding that now points at a
          // different Discord id (account relinked mid-exchange).
          const { data: userNow } = await admin.auth.admin.getUserById(authUserId);
          const metaNow = (
            userNow?.user?.app_metadata as unknown as { discord_id?: string } | null
          )?.discord_id;
          if (metaNow && metaNow !== discordId) {
            await cleanupOrphan();
          return Response.json({ error: "Discord link changed" }, { status: 409 });
          }
          const freshMetadata =
            (userNow?.user?.app_metadata as Record<string, unknown> | null) ??
            existingAppMetadata;
          await admin.auth.admin.updateUserById(authUserId, {
            app_metadata: { ...freshMetadata, discord_id: discordId },
          });
        } catch {
          /* best-effort */
        }

        if (wasExisting) {
          // Existing account: refresh the Discord display fields and
          // scrub any legacy user_metadata discord_id so nothing
          // downstream can trust it. Existing user_metadata keys are
          // spread first (#8): GoTrue replaces the object wholesale,
          // and a fresh object wiped admin_granted_by /
          // admin_created_by attribution and avatar_source, so a
          // promoted alt survived its granter's demotion and a B+
          // avatar survived entitlement end.
          // profiles.display_name / avatar_url are NOT overwritten
          // (#169): the chosen or admin-set profile stands, and a
          // Discord avatar must not bypass the Bimyah!+ avatar gate.
          try {
            const { data: currentUser } =
              await admin.auth.admin.getUserById(authUserId);
            const existingUserMetadata =
              (currentUser?.user?.user_metadata as
                | Record<string, unknown>
                | null) ?? {};
            await admin.auth.admin.updateUserById(authUserId, {
              user_metadata: {
                ...existingUserMetadata,
                discord_id: null,
                discord_username: discordUser.username,
              },
            });
          } catch {
            /* best-effort */
          }
        }

        // Final recheck immediately before minting (#115): if the owner
        // unlinked or relinked while this request was in flight, no
        // session is issued. (A transactional tombstone/version in the
        // unlink RPCs would close the remaining milliseconds-wide gap;
        // flagged for the SQL batch.)
        if (!(await bindingStillHeld())) {
          await cleanupOrphan();
          return Response.json({ error: "Discord link changed" }, { status: 409 });
        }

        // 5. Mint a Supabase session via magic link. This NEVER touches the
        // user's password. The old code overwrote the password with a random
        // one, which would destroy a linked web account's password.
        if (!authEmail) {
          await cleanupOrphan();
          return Response.json({ error: "Account lookup failed" }, { status: 500 });
        }
        const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
          type: "magiclink",
          email: authEmail,
        });
        const otp = (linkData as { properties?: { email_otp?: string } } | null)?.properties?.email_otp;
        if (linkErr || !otp) {
          await cleanupOrphan();
          return Response.json({ error: "Sign-in failed" }, { status: 500 });
        }
        const { data: sessionData, error: verifyErr } = await admin.auth.verifyOtp({
          type: "magiclink",
          email: authEmail,
          token: otp,
        });
        if (verifyErr || !sessionData.session) {
          await cleanupOrphan();
          return Response.json({ error: "Sign-in failed" }, { status: 500 });
        }

        // Post-mint recheck (#168): an unlink landing between the
        // final recheck and verifyOtp must not hand the caller the
        // tokens. The minted session row is orphaned server-side;
        // nothing usable leaves this handler.
        if (!(await bindingStillHeld())) {
          await cleanupOrphan();
          return Response.json({ error: "Discord link changed" }, { status: 409 });
        }

        return Response.json({
          access_token: sessionData.session.access_token,
          refresh_token: sessionData.session.refresh_token,
          discord_user_id: discordId,
        });
      },
    },
  },
});
