import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { checkRateLimit } from "@/lib/server/rateLimit";

const sendSchema = z.object({
  recipient: z.string().trim().min(1).max(255),
  amount: z.number().int().min(1).max(1_000_000),
  note: z.string().trim().max(140).optional(),
  // Client-generated per intended payment (audit 2026-12-25
  // #116): a retry or double-submit with the same key returns
  // the original transfer instead of paying twice.
  idempotency_key: z.string().min(8).max(200).optional(),
});

async function resolveRecipient(identifier: string, selfId: string) {
  const trimmed = identifier.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed.includes("@")) {
    // Targeted email lookup, not a 1000-user listing.
    const { data: matches, error } = await supabaseAdmin.rpc(
      "lookup_user_by_email" as never,
      { _email: lower } as never,
    );
    if (error) throw new Error("Recipient lookup failed");
    const found = (
      matches as Array<{ id: string; email_confirmed: boolean }> | null
    )?.[0];
    const match = found
      ? { id: found.id, email_confirmed_at: found.email_confirmed ? "yes" : null }
      : undefined;
    // One generic outcome for unknown, self, and unconfirmed
    // addresses (audit 2026-12-18 #109 enumeration), and an
    // unconfirmed pre-registration never receives value meant for
    // the mailbox owner (#160).
    if (!match || match.id === selfId || !match.email_confirmed_at) {
      throw new Error("That recipient cannot receive Bimbucks.");
    }
    const { data: prof } = await supabaseAdmin
      .from("profiles")
      .select("id, display_name")
      .eq("id", match.id)
      .maybeSingle();
    return { id: match.id, display_name: prof?.display_name ?? "Player" };
  }

  // display name lookup (case-insensitive)
  const { data: profs, error } = await supabaseAdmin
    .from("profiles")
    .select("id, display_name")
    .ilike("display_name", trimmed.replace(/[\\%_]/g, (c) => `\\${c}`))
    .limit(2);
  if (error) throw new Error("Recipient lookup failed");
  if (!profs || profs.length === 0) throw new Error("No player found with that name");
  if (profs.length > 1) throw new Error("Multiple players match that name — use an email instead");
  if (profs[0].id === selfId) throw new Error("You cannot send Bimbucks to yourself");
  return { id: profs[0].id as string, display_name: profs[0].display_name as string };
}

export const sendBimbucks = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => sendSchema.parse(d))
  .handler(async ({ data, context }) => {
    // Each email attempt lists up to 1000 auth users; bound it per
    // caller (audit 2026-12-18 #108).
    if (!(await checkRateLimit(`bimbucks-send:${context.userId}`, 20, 3600))) {
      throw new Error("Too many transfers. Try again in a bit.");
    }
    const recipient = await resolveRecipient(data.recipient, context.userId);

    const { data: result, error } = await supabaseAdmin.rpc("transfer_bimbucks", {
      _sender_id: context.userId,
      _recipient_id: recipient.id,
      _amount: data.amount,
      _note: data.note ?? undefined,
      _idempotency_key: data.idempotency_key ?? undefined,
    } as never);
    if (error) {
      // Email recipients get the same generic outcome as an
      // unresolvable address (audit 2026-12-25 #164), so a failed
      // transfer cannot confirm the account exists.
      if (data.recipient.includes("@")) {
        throw new Error("That recipient cannot receive Bimbucks.");
      }
      throw new Error(error.message);
    }

    return {
      ok: true as const,
      recipient_name: recipient.display_name,
      amount: data.amount,
      sender_bimbucks: (result as { sender_bimbucks: number })?.sender_bimbucks ?? 0,
    };
  });

export const listUnseenTransfers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await supabaseAdmin
      .from("bimbuck_transfers")
      .select("id, sender_id, amount, note, created_at")
      .eq("recipient_id", context.userId)
      .is("seen_at", null)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    if (rows.length === 0) return { rows: [] as Array<{ id: string; sender_name: string; amount: number; note: string | null; created_at: string }> };

    const senderIds = Array.from(new Set(rows.map((r) => r.sender_id)));
    const { data: profs } = await supabaseAdmin
      .from("profiles")
      .select("id, display_name")
      .in("id", senderIds);
    const nameById = new Map<string, string>();
    for (const p of profs ?? []) nameById.set(p.id as string, (p.display_name as string) ?? "Player");

    return {
      rows: rows.map((r) => ({
        id: r.id as string,
        sender_name: nameById.get(r.sender_id as string) ?? "Player",
        amount: r.amount as number,
        note: (r.note as string | null) ?? null,
        created_at: r.created_at as string,
      })),
    };
  });

const markSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) });
export const markTransfersSeen = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => {
    const ids = (d as { ids?: unknown })?.ids;
    if (Array.isArray(ids) && ids.length > 100) throw new Error("Too many transfers.");
    return markSchema.parse(d);
  })
  .handler(async ({ data, context }) => {
    await supabaseAdmin
      .from("bimbuck_transfers")
      .update({ seen_at: new Date().toISOString() })
      .eq("recipient_id", context.userId)
      .in("id", data.ids);
    return { ok: true };
  });
