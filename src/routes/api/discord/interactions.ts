// POST /api/discord/interactions
// Handles Discord interactions for the Bimyah app. Verifies Discord's
// Ed25519 signature, responds to PING, answers /play with the Activity
// rich card, and hands every other slash command and button click to
// the bot brain in src/discord/bot.ts (the same command set as the
// Yapin' bot: link, profile, bank, send, challenges, ref, bmart, decor).
import { createFileRoute } from "@tanstack/react-router";
import {
  handleCommandInteraction,
  handleComponentInteraction,
} from "@/discord/bot";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

// Discord public key for the Bimyah app (not secret)
const DISCORD_PUBLIC_KEY = "9d8ad0b463c02515345e64e15fef90e95fbb6aa2c9a3bdca0ebe188cc53d44af";

// Replay dedupe (#30/#175): a captured signed interaction is valid
// for the whole 300s timestamp window, and commands like /send,
// /unlink and /link must not run twice. The durable claim RPC inserts
// the interaction id under a unique constraint before dispatch, so a
// replay landing on a different isolate is refused too. The
// per-isolate map remains as the fallback until that migration lands
// (RPC error), never as the only guard once it has.
const seenInteractions = new Map<string, number>();
const INTERACTION_DEDUPE_MS = 10 * 60 * 1000;
function claimInteraction(id: unknown): boolean {
  if (typeof id !== "string" || !/^[0-9]{5,25}$/.test(id)) return false;
  const now = Date.now();
  if (seenInteractions.size > 4096) {
    for (const [k, at] of seenInteractions) {
      if (now - at >= INTERACTION_DEDUPE_MS) seenInteractions.delete(k);
    }
  }
  const seenAt = seenInteractions.get(id);
  if (seenAt !== undefined && now - seenAt < INTERACTION_DEDUPE_MS) return false;
  seenInteractions.set(id, now);
  return true;
}

async function claimInteractionDurable(id: unknown): Promise<boolean> {
  if (!claimInteraction(id)) return false;
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "claim_discord_interaction" as never,
      { p_interaction_id: id } as never,
    );
    if (error) return true; // migration not landed yet: map already claimed
    return data === true;
  } catch {
    return true;
  }
}

async function verifySignature(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  body: string
): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const keyData = new Uint8Array(
      publicKeyHex.match(/.{2}/g)!.map((b) => parseInt(b, 16))
    );
    const sigData = new Uint8Array(
      signatureHex.match(/.{2}/g)!.map((b) => parseInt(b, 16))
    );
    const key = await crypto.subtle.importKey(
      "raw",
      keyData,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const data = encoder.encode(timestamp + body);
    return await crypto.subtle.verify("Ed25519", key, sigData, data);
  } catch {
    return false;
  }
}

export const Route = createFileRoute("/api/discord/interactions")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const signature = request.headers.get("x-signature-ed25519");
        const timestamp = request.headers.get("x-signature-timestamp");
        const body = await request.text();

        if (!signature || !timestamp) {
          return Response.json({ error: "Missing signature" }, { status: 401 });
        }

        // Reject stale timestamps so a captured interaction cannot be
        // replayed later (the signature covers the timestamp).
        const tsSeconds = Number(timestamp);
        if (!Number.isFinite(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > 300) {
          return Response.json({ error: "Stale timestamp" }, { status: 401 });
        }

        const valid = await verifySignature(
          DISCORD_PUBLIC_KEY,
          signature,
          timestamp,
          body
        );
        if (!valid) {
          return Response.json({ error: "Invalid signature" }, { status: 401 });
        }

        const interaction = JSON.parse(body);

        // PING (type 1) -> PONG (type 1)
        if (interaction.type === 1) {
          return Response.json({ type: 1 });
        }

        // Every state-changing interaction runs at most once (#30).
        // Claim the id before dispatch so a concurrent replay loses.
        if (
          (interaction.type === 2 || interaction.type === 3) &&
          !(await claimInteractionDurable(interaction.id))
        ) {
          return Response.json({
            type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
            data: { content: "That action was already processed.", flags: 64 },
          });
        }

        // Slash command (type 2)
        if (interaction.type === 2) {
          const commandName = interaction.data?.name;

          if (commandName === "play") {
            // Respond with the Activity URL. Discord auto-generates the rich
            // game card embed (like pasting the link manually).
            return Response.json({
              type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
              data: {
                content: "https://discord.com/activities/1560384511793958922",
              },
            });
          }

          return Response.json(await handleCommandInteraction(interaction));
        }

        // Message component (type 3): button clicks
        if (interaction.type === 3) {
          return Response.json(await handleComponentInteraction(interaction));
        }

        return Response.json({ error: "Unknown interaction type" }, { status: 400 });
      },
    },
  },
});
