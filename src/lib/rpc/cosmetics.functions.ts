import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { currentEntitlement } from "@/lib/server/entitlement.server";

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

async function userIsPlus(userId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("subscriptions")
    .select("id, plan, status, current_period_end")
    .eq("user_id", userId)
    .eq("status", "active");
  return !!currentEntitlement(data);
}

const setAvatarSchema = z.object({
  avatarUrl: z.string().url().nullable(),
});

/** Set or clear the current user's avatar URL. Requires Bimyah!+ unless clearing. */
export const setMyAvatar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => setAvatarSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    if (data.avatarUrl) {
      const isPlus = await userIsPlus(userId);
      if (!isPlus) throw new Error("Bimyah!+ is required to set a custom avatar.");
      assertOwnUploadUrl(data.avatarUrl, "avatars", userId);
    }
    // Provenance lands in the same update as the avatar itself
    // (audit 2026-12-25 #160): profiles.avatar_source is
    // service-role only, unlike user-writable user_metadata, and
    // a failed write fails the whole set instead of leaving an
    // untagged B+ avatar behind.
    const { error } = await supabaseAdmin
      .from("profiles")
      .update({
        avatar_url: data.avatarUrl,
        avatar_source: data.avatarUrl ? "bplus" : null,
      } as never)
      .eq("id", userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

const setCardBackSchema = z.object({
  imageUrl: z.string().url(),
});

/** Add a new card back and mark it as active. Requires Bimyah!+. */
export const setMyActiveCardBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => setCardBackSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { userId } = context;
    const isPlus = await userIsPlus(userId);
    if (!isPlus) throw new Error("Bimyah!+ is required to set a custom card back.");
    assertOwnUploadUrl(data.imageUrl, "card-backs", userId);

    // Reuse the active row's slot when there is one, so swapping
    // the custom card back never accumulates rows past the slot
    // count. A first custom card back goes through the atomic
    // slot-checked RPC (the B+ free slot covers it).
    const { data: active } = await supabaseAdmin
      .from("card_backs")
      .select("id")
      .eq("user_id", userId)
      .eq("is_active", true)
      .maybeSingle();
    if (active) {
      const { error } = await supabaseAdmin
        .from("card_backs")
        .update({ image_url: data.imageUrl })
        .eq("id", active.id);
      if (error) throw new Error(error.message);
      return { ok: true };
    }
    const { error } = await supabaseAdmin.rpc("add_custom_card_back", {
      _user_id: userId,
      _image_url: data.imageUrl,
      _activate: true,
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** Clear the current user's active card back. */
export const clearMyActiveCardBack = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId } = context;
    await supabaseAdmin
      .from("card_backs")
      .update({ is_active: false })
      .eq("user_id", userId)
      .eq("is_active", true);
    return { ok: true };
  });

/** Return the signed-in user's cosmetics + equipped decor URLs for use at
 *  game creation. The equipped decor (title / badge / victory) travels with
 *  the player payload; backgrounds and tabletop / table art only render in
 *  game when the player is the host (enforced client-side). */
export const getMyCosmetics = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId, supabase } = context;
    const [{ data: profile }, { data: cardBack }, { data: equipped }] =
      await Promise.all([
        // avatar_source postdates the generated Database types.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabaseAdmin as any).from("profiles").select("avatar_url, avatar_source").eq("id", userId).maybeSingle(),
        supabase
          .from("card_backs")
          .select("image_url")
          .eq("user_id", userId)
          .eq("is_active", true)
          .maybeSingle(),
        supabase
          .from("user_equipped")
          .select(
            "title_id, badge_id, badge_id_2, emblem_id, emblem_id_2, victory_id, background_id, tabletop_id, table_art_id",
          )
          .eq("user_id", userId)
          .maybeSingle(),
      ]);

    // "Random" decor (equipped id "__random__") resolves to a random owned
    // item of that kind, picked fresh on every call (i.e. every match).
    // Badges and emblems never randomize.
    const RANDOM_KIND_BY_COL: Record<string, string> = {
      title_id: "title",
      victory_id: "victory",
      background_id: "background",
      tabletop_id: "tabletop",
      table_art_id: "table_art",
    };
    const eff: Record<string, string | null> = {
      title_id: equipped?.title_id ?? null,
      badge_id: equipped?.badge_id ?? null,
      badge_id_2: equipped?.badge_id_2 ?? null,
      emblem_id: equipped?.emblem_id ?? null,
      emblem_id_2: equipped?.emblem_id_2 ?? null,
      victory_id: equipped?.victory_id ?? null,
      background_id: equipped?.background_id ?? null,
      tabletop_id: equipped?.tabletop_id ?? null,
      table_art_id: equipped?.table_art_id ?? null,
    };
    const randomCols = Object.keys(RANDOM_KIND_BY_COL).filter(
      (c) => eff[c] === "__random__",
    );
    if (randomCols.length) {
      const { data: inv } = await supabase
        .from("user_inventory")
        .select("kind, item_id")
        .eq("user_id", userId);
      for (const col of randomCols) {
        const pool = (inv ?? [])
          .filter((r) => r.kind === RANDOM_KIND_BY_COL[col])
          .map((r) => r.item_id as string);
        eff[col] = pool.length
          ? pool[Math.floor(Math.random() * pool.length)]
          : null;
      }
    }

    const ids = [
      eff.title_id,
      eff.badge_id,
      eff.badge_id_2,
      eff.emblem_id,
      eff.emblem_id_2,
      eff.victory_id,
      eff.background_id,
      eff.tabletop_id,
      eff.table_art_id,
    ].filter((v): v is string => !!v);

    const urlById = new Map<string, string>();
    const effectById = new Map<string, string>();
    if (ids.length) {
      const { data: prods } = await supabaseAdmin
        .from("bmart_products")
        .select("id, image_url, effect_type")
        .in("id", ids);
      for (const p of prods ?? []) {
        if (p.image_url) urlById.set(p.id as string, p.image_url as string);
        if (p.effect_type) effectById.set(p.id as string, p.effect_type as string);
      }
    }

    const lookup = (id: string | null | undefined) =>
      id ? urlById.get(id) ?? null : null;
    const lookupEffect = (id: string | null | undefined) =>
      id ? effectById.get(id) ?? null : null;

    // Hide a B+-sourced avatar once entitlement ends (#155/#160);
    // the tag is the server-only profiles.avatar_source now.
    // Untagged legacy and admin-set avatars keep showing.
    let avatarUrl = (profile?.avatar_url as string | null) ?? null;
    const isPlus = await userIsPlus(userId);
    if (
      avatarUrl &&
      !isPlus &&
      (profile as { avatar_source?: string | null } | null)?.avatar_source ===
        "bplus"
    ) {
      avatarUrl = null;
    }
    // The B+ free custom card slot ends with entitlement (audit
    // 2026-12-25 #100): the active back shows only while plus, or
    // when purchased slots cover every stored custom back.
    let cardBackUrl = (cardBack?.image_url as string | null) ?? null;
    if (cardBackUrl && !isPlus) {
      const [{ data: wallet }, { count: backCount }] = await Promise.all([
        supabaseAdmin
          .from("wallets")
          .select("custom_slots_purchased")
          .eq("user_id", userId)
          .maybeSingle(),
        supabaseAdmin
          .from("card_backs")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId),
      ]);
      const purchased =
        (wallet as { custom_slots_purchased?: number } | null)
          ?.custom_slots_purchased ?? 0;
      if (purchased < (backCount ?? 0)) cardBackUrl = null;
    }
    // Server-owned card-back set (audit 2026-12-25 #79/#147):
    // slot resolution filters the local id-to-URL map against
    // this, so a revoked/refunded back or a copied URL stops
    // rendering, and Founding Carder requires live Bimyah!+.
    const [{ data: customBacks }, { data: invBacks }] = await Promise.all([
      supabaseAdmin
        .from("card_backs")
        .select("image_url")
        .eq("user_id", userId),
      supabaseAdmin
        .from("user_inventory")
        .select("item_id")
        .eq("user_id", userId)
        .eq("kind", "card_back"),
    ]);
    const ownedCardBackUrls: string[] = [];
    // Custom backs follow the same lapse rule as the active back:
    // plus, or purchased slots covering every stored back.
    if (isPlus || cardBackUrl) {
      for (const b of customBacks ?? []) {
        if (b.image_url) ownedCardBackUrls.push(b.image_url as string);
      }
    }
    const invIds = (invBacks ?? []).map((r) => r.item_id as string);
    if (invIds.length) {
      const { data: prods } = await supabaseAdmin
        .from("bmart_products")
        .select("image_url")
        .in("id", invIds);
      for (const p of prods ?? []) {
        if (p.image_url) ownedCardBackUrls.push(p.image_url as string);
      }
    }
    return {
      avatarUrl,
      cardBackUrl,
      ownedCardBackUrls,
      foundingCarder: isPlus,
      titleUrl: lookup(eff.title_id),
      badgeUrl: lookup(eff.badge_id),
      badgeUrl2: lookup(eff.badge_id_2),
      emblemUrl: lookup(eff.emblem_id),
      emblemUrl2: lookup(eff.emblem_id_2),
      victoryUrl: lookup(eff.victory_id),
      victoryEffectType: lookupEffect(eff.victory_id),
      backgroundUrl: lookup(eff.background_id),
      tabletopUrl: lookup(eff.tabletop_id),
      tableArtUrl: lookup(eff.table_art_id),
    };
  });

