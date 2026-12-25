import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { currentEntitlement } from "@/lib/server/entitlement.server";

export const SLOT_COST_BIMBUCKS = 250;
/** Only the caller's own uploaded file in the given bucket may be
    registered (audit 2026-12-18 #96): arbitrary external https
    images would auto-load from an attacker host in other players'
    browsers and bypass upload validation. */
function assertOwnUploadUrl(raw: string, bucket: string, userId: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("That image URL is not valid.");
  }
  const configured = process.env.SUPABASE_URL;
  const ownHost = configured ? new URL(configured).hostname : null;
  const prefix = `/storage/v1/object/public/${bucket}/${userId}/`;
  const filename = u.pathname.slice(prefix.length);
  if (
    u.protocol !== "https:" ||
    (ownHost ? u.hostname !== ownHost : !u.hostname.endsWith(".supabase.co")) ||
    !u.pathname.startsWith(prefix) ||
    !/^[A-Za-z0-9._-]+\.(png|jpe?g|webp|gif)$/i.test(filename)
  ) {
    throw new Error("Upload the image first, then add it from your uploads.");
  }
}


/** Return the current player's wallet + custom card-back state. */
export const getMyCustomCardState = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId, supabase } = context;
    const [walletRes, cardsRes] = await Promise.all([
      supabase
        .from("wallets")
        .select("bimbucks, custom_slots_purchased")
        .eq("user_id", userId)
        .maybeSingle(),
      supabase
        .from("card_backs")
        .select("id, image_url, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: true }),
    ]);
    return {
      bimbucks: (walletRes.data?.bimbucks as number) ?? 0,
      customSlotsPurchased:
        (walletRes.data?.custom_slots_purchased as number) ?? 0,
      cardBacks: (cardsRes.data ?? []) as Array<{
        id: string;
        image_url: string;
        created_at: string;
      }>,
    };
  });

/** Purchase N custom card-back slots at 250 Bimbucks each (atomic). */
export const purchaseCustomCardSlots = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ quantity: z.number().int().min(1).max(50) }).parse(d))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const { data: rpc, error } = await supabaseAdmin.rpc(
      "purchase_custom_card_slots",
      { _user_id: userId, _quantity: data.quantity },
    );
    if (error) throw new Error(error.message);
    return rpc as { bimbucks: number; custom_slots_purchased: number };
  });

/** Add a new uploaded image to the user's next empty unlocked slot.
 *  Slot accounting runs in add_custom_card_back (migration
 *  20261212030000), which locks per user so concurrent adds cannot
 *  exceed purchased slots plus the B+ free slot. */
export const addCustomCardBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ imageUrl: z.string().url() }).parse(d))
  .handler(async ({ data, context }) => {
    assertOwnUploadUrl(data.imageUrl, "card-backs", context.userId);
    const { error } = await supabaseAdmin.rpc("add_custom_card_back", {
      _user_id: context.userId,
      _image_url: data.imageUrl,
      _activate: false,
    });
    if (error) {
      // Slot authorization failed after the upload (audit
      // 2026-12-25 #70): reap the orphaned object server-side so
      // it does not depend on the client cleaning up. The storage
      // quota trigger bounds direct-upload orphans meanwhile.
      const marker = "/storage/v1/object/public/card-backs/";
      const path = data.imageUrl.split(marker)[1];
      if (path) {
        await supabaseAdmin.storage
          .from("card-backs")
          .remove([decodeURIComponent(path)])
          .catch(() => {});
      }
      throw new Error(error.message);
    }
    return { ok: true };
  });
