import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { CHALLENGES } from "@/lib/challenges";
import { currentEntitlement } from "@/lib/server/entitlement.server";

const KINDS = [
  "card_back",
  "title",
  "badge",
  "emblem",
  "victory",
  "background",
  "tabletop",
  "table_art",
] as const;
export type DecorKind = (typeof KINDS)[number];

const equippedKindToColumn: Record<DecorKind, string> = {
  card_back: "card_back_id",
  title: "title_id",
  badge: "badge_id",
  emblem: "emblem_id",
  victory: "victory_id",
  background: "background_id",
  tabletop: "tabletop_id",
  table_art: "table_art_id",
};

export type DecorInventoryItem = {
  kind: DecorKind;
  item_id: string;
  acquired_at: string;
  name: string | null;
  image_url: string | null;
};

/** Inventory + currently equipped selections for the signed-in user.
 *  Each inventory row is augmented with `name` and `image_url` looked up
 *  from `bmart_products` so the profile can show real previews. */
export const getMyDecor = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const [{ data: inv }, { data: eq }, { data: wallet }, { data: sub }] =
      await Promise.all([
        supabase
          .from("user_inventory")
          .select("kind, item_id, acquired_at")
          .eq("user_id", userId),
        supabase
          .from("user_equipped")
          .select("*")
          .eq("user_id", userId)
          .maybeSingle(),
        supabase
          .from("wallets")
          .select("badge_slots_purchased, emblem_slots_purchased")
          .eq("user_id", userId)
          .maybeSingle(),
        supabase
          .from("subscriptions")
          .select("id, plan, status, current_period_end")
          .eq("user_id", userId)
          .eq("status", "active"),
      ]);
    const inventoryRows = (inv ?? []) as Array<{
      kind: DecorKind;
      item_id: string;
      acquired_at: string;
    }>;
    const ids = Array.from(new Set(inventoryRows.map((r) => r.item_id)));
    let productMap = new Map<string, { name: string | null; image_url: string | null }>();
    if (ids.length) {
      const { data: prods } = await supabase
        .from("bmart_products")
        .select("id, name, image_url")
        .in("id", ids);
      productMap = new Map(
        (prods ?? []).map((p) => [
          p.id as string,
          {
            name: (p.name as string | null) ?? null,
            image_url: (p.image_url as string | null) ?? null,
          },
        ]),
      );
    }
    const inventory: DecorInventoryItem[] = inventoryRows.map((r) => ({
      ...r,
      name: productMap.get(r.item_id)?.name ?? null,
      image_url: productMap.get(r.item_id)?.image_url ?? null,
    }));
    const isPlus = !!currentEntitlement(sub);
    const purchased = (wallet?.badge_slots_purchased as number | undefined) ?? 0;
    const badgeSlotCount = Math.min(2, 1 + purchased + (isPlus ? 1 : 0));
    const emblemPurchased =
      (wallet?.emblem_slots_purchased as number | undefined) ?? 0;
    const emblemSlotCount = Math.min(2, 1 + emblemPurchased + (isPlus ? 1 : 0));
    return {
      inventory,
      equipped: (eq ?? null) as null | Record<string, string | null>,
      badgeSlotCount,
      badgeSlotsPurchased: purchased,
      emblemSlotCount,
      emblemSlotsPurchased: emblemPurchased,
      isPlus,
    };
  });


const equipSchema = z.object({
  kind: z.enum(KINDS),
  itemId: z.string().nullable(),
  /** For badges/emblems, slot 2 writes to `<kind>_id_2`. */
  slot: z.union([z.literal(1), z.literal(2)]).optional(),
});

/** Equip (or clear with null) the given decor kind for the signed-in user.
 *  For badges and emblems, an optional slot (1|2) targets the primary or secondary column. */
export const setEquipped = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => equipSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    let col = equippedKindToColumn[data.kind];
    if (data.slot === 2 && (data.kind === "badge" || data.kind === "emblem")) {
      col = `${data.kind}_id_2`;
    }
    const payload: Record<string, string | null> = { user_id: userId };
    payload[col] = data.itemId;
    const { error } = await supabase
      .from("user_equipped")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .upsert(payload as any, { onConflict: "user_id" });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** Spend 150 Bimbucks to unlock the second badge slot. Returns updated wallet. */
export const purchaseBadgeSlot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin.rpc("purchase_badge_slot", {
      _user_id: context.userId,
    });
    if (error) throw new Error(error.message);
    return data as { bimbucks: number; badge_slots_purchased: number };
  });

/** Spend 150 Bimbucks to unlock the second emblem slot. Returns updated wallet. */
export const purchaseEmblemSlot = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin.rpc("purchase_emblem_slot", {
      _user_id: context.userId,
    });
    if (error) throw new Error(error.message);
    return data as { bimbucks: number; emblem_slots_purchased: number };
  });


const purchaseSchema = z.object({
  itemId: z.string(),
  itemName: z.string().min(1).max(200),
  currency: z.enum(["bimbucks", "bimbits"]),
  price: z.number().int().min(0).max(10_000_000),
  kind: z.enum(KINDS),
});

/** Category to inventory kind, mirroring CATEGORY_KIND in src/discord/bot.ts.
 *  bplus_rewards (and unknown categories) have no kind and cannot be bought. */
const CATEGORY_KIND: Record<string, DecorKind | null> = {
  tabletops: "tabletop",
  cards: "card_back",
  backgrounds: "background",
  titles: "title",
  victory: "victory",
  badges: "badge",
  emblems: "emblem",
  bplus_rewards: null,
};

/** Atomically purchase a Bmart item: debit wallet, add to inventory, record ledger.
 *  Name, price, and kind are derived server-side from bmart_products; the
 *  client-supplied itemName/price/kind in the payload are ignored (kept in
 *  the schema so existing callers keep working unchanged). The client only
 *  chooses which currency to pay in; the price for that currency comes from
 *  the catalog row. */
export const purchaseItem = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => purchaseSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: prod } = await supabaseAdmin
      .from("bmart_products")
      .select("name, price, alt_price, currency, kind, category, hidden")
      .eq("id", data.itemId)
      .maybeSingle();
    if (!prod || prod.hidden) {
      throw new Error("That item is no longer available in Bmart.");
    }
    const { data: purged } = await supabaseAdmin
      .from("bmart_purged_items")
      .select("id")
      .eq("id", data.itemId)
      .maybeSingle();
    if (purged) {
      throw new Error("That item is no longer available in Bmart.");
    }
    const price = data.currency === prod.currency ? prod.price : prod.alt_price;
    if (price == null || price < 0) {
      throw new Error(
        `That item can't be bought with ${data.currency === "bimbucks" ? "Bimbucks" : "Bimbits"}.`,
      );
    }
    const kind = (prod.kind as DecorKind | null) ?? CATEGORY_KIND[prod.category ?? ""];
    if (!kind || !KINDS.includes(kind)) {
      throw new Error("That item can't be bought yet. Ask an admin to set its Decor sub-category.");
    }
    const itemName = prod.name?.trim() || data.itemId;

    // Enforce Bimyah!+ gating: if the product belongs to a custom category
    // marked requires_plus, the buyer must have an active subscription.
    const category = prod.category as string | null | undefined;
    if (category) {
      const { data: cat, error: catErr } = await supabaseAdmin
        .from("bmart_custom_categories")
        .select("requires_plus, hidden")
        .eq("id", category)
        .maybeSingle();
      if (catErr) throw new Error(catErr.message);
      // A non-built-in category with no category row (deleted by an
      // admin, who does not touch products) is not ungated: the
      // product's gate is unknowable, so it is not buyable until an
      // admin recategorizes it (audit 2026-12-18 #97). Enforcing
      // the gate inside purchase_bmart_item is the SQL fix for the
      // remaining pre-check race.
      if (!cat && !(category in CATEGORY_KIND)) {
        throw new Error("That item is no longer available in Bmart.");
      }
      if (cat?.hidden) {
        throw new Error("That item is no longer available in Bmart.");
      }
      // bplus_rewards is plus-gated by definition, even when no
      // bmart_custom_categories row marks it requires_plus (#150).
      if (cat?.requires_plus || category === "bplus_rewards") {
        const { data: subs } = await supabaseAdmin
          .from("subscriptions")
          .select("id, plan, status, current_period_end")
          .eq("user_id", userId)
          .eq("status", "active");
        if (!currentEntitlement(subs)) {
          throw new Error("Bimyah!+ membership is required to purchase items in this category.");
        }
      }
    }

    const { data: res, error } = await supabaseAdmin.rpc("purchase_bmart_item", {
      _user_id: userId,
      _item_id: data.itemId,
      _item_name: itemName,
      _currency: data.currency,
      _price: price,
      _kind: kind,
    });
    if (error) throw new Error(error.message);
    void supabase;
    return res as { bimbucks: number; bimbits: number };
  });


/** Recent purchase history for the signed-in user. */
/**
 * Bank activity feed (Ronya 2026-10-25): purchases AND gains in one list.
 * Sources: purchase_ledger (spends; admin gifts are gains), awarded
 * challenges (Bimbits gains), and bimbuck_transfers (in = gain, out =
 * spend). Rows carry a signed direction via `gain` so the Bank UI can
 * render +green / -gold.
 */
export const getMyLedger = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    type Row = {
      id: string;
      item_name: string;
      currency: string;
      price: number;
      gain: boolean;
      created_at: string;
    };
    const rows: Row[] = [];
    const { data } = await supabase
      .from("purchase_ledger")
      .select("id, item_id, item_name, currency, price, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100);
    for (const r of data ?? []) {
      rows.push({
        id: `pl-${r.id as string}`,
        item_name: r.item_name as string,
        currency: r.currency as string,
        price: r.price as number,
        gain: (r.item_id as string) === "admin_gift",
        created_at: r.created_at as string,
      });
    }
    const { data: awarded } = await supabase
      .from("user_challenges")
      .select("challenge_id, completed_at, updated_at")
      .eq("user_id", userId)
      .eq("awarded", true);
    for (const r of awarded ?? []) {
      const def = CHALLENGES.find((c) => c.id === (r.challenge_id as string));
      if (!def) continue;
      rows.push({
        id: `ch-${def.id}`,
        item_name: `Challenge reward: ${def.name}`,
        currency: "bimbits",
        price: def.reward,
        gain: true,
        created_at: (r.completed_at as string) ?? (r.updated_at as string),
      });
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [{ data: tIn }, { data: tOut }] = await Promise.all([
      supabaseAdmin
        .from("bimbuck_transfers")
        .select("id, sender_id, amount, note, created_at")
        .eq("recipient_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
      supabaseAdmin
        .from("bimbuck_transfers")
        .select("id, recipient_id, amount, note, created_at")
        .eq("sender_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
    ]);
    const otherIds = Array.from(
      new Set([
        ...(tIn ?? []).map((r) => r.sender_id as string),
        ...(tOut ?? []).map((r) => r.recipient_id as string),
      ]),
    );
    const nameById = new Map<string, string>();
    if (otherIds.length > 0) {
      const { data: profs } = await supabaseAdmin
        .from("profiles")
        .select("id, display_name")
        .in("id", otherIds);
      for (const p of profs ?? []) {
        nameById.set(p.id as string, (p.display_name as string) ?? "Player");
      }
    }
    for (const r of tIn ?? []) {
      const note = (r.note as string | null)?.trim();
      rows.push({
        id: `tin-${r.id as string}`,
        item_name: `From ${nameById.get(r.sender_id as string) ?? "Player"}${note ? `: ${note}` : ""}`,
        currency: "bimbucks",
        price: r.amount as number,
        gain: true,
        created_at: r.created_at as string,
      });
    }
    for (const r of tOut ?? []) {
      const note = (r.note as string | null)?.trim();
      rows.push({
        id: `tout-${r.id as string}`,
        item_name: `To ${nameById.get(r.recipient_id as string) ?? "Player"}${note ? `: ${note}` : ""}`,
        currency: "bimbucks",
        price: r.amount as number,
        gain: false,
        created_at: r.created_at as string,
      });
    }
    rows.sort(
      (a, b) => +new Date(b.created_at) - +new Date(a.created_at),
    );
    return { rows: rows.slice(0, 100) };
  });

async function assertAdmin(userId: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (error) throw new Error("Role check failed");
  if (!data) throw new Response("Forbidden", { status: 403 });
}

const adminTestUploadSchema = z.object({
  kind: z.enum(KINDS),
  name: z.string().min(1).max(120),
  image_url: z.string().url().max(500),
});

/** Admin-only: register a test decor item (creates a hidden bmart_products
 *  row + adds it to the admin's own inventory so it appears under the matching
 *  category in the profile Decor tab). */
export const adminCreateTestDecor = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => adminTestUploadSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const id = `test_${data.kind}_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const categoryByKind: Partial<Record<DecorKind, string>> = {
      card_back: "cards",
      title: "titles",
      victory: "victory",
      background: "backgrounds",
      tabletop: "tabletops",
      emblem: "emblems",
    };
    const { error: prodErr } = await supabaseAdmin.from("bmart_products").insert({
      id,
      name: data.name,
      price: 0,
      currency: "bimbucks",
      category: categoryByKind[data.kind] ?? null,
      hidden: true,
      image_url: data.image_url,
      is_custom: true,
      kind: data.kind,
    });
    if (prodErr) throw new Error(prodErr.message);
    const { error: invErr } = await supabaseAdmin.from("user_inventory").insert({
      user_id: context.userId,
      kind: data.kind,
      item_id: id,
      source: "admin_test",
    });
    if (invErr) throw new Error(invErr.message);
    return { id, name: data.name, image_url: data.image_url };
  });

const deleteInventorySchema = z.object({
  kind: z.enum(KINDS),
  itemId: z.string().min(1).max(200),
});

/** Delete an item from the signed-in user's inventory. Purchase
 *  ledger history is kept. If the item is currently equipped, unequip it so
 *  the default takes over. Admin test items (id starts with `test_`) also
 *  remove the underlying bmart_products row when no longer owned. */
export const deleteMyInventoryItem = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => deleteInventorySchema.parse(d))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { userId } = context;
    const col = equippedKindToColumn[data.kind];

    const { data: eq } = await supabaseAdmin
      .from("user_equipped")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();
    const eqRow = (eq ?? {}) as Record<string, string | null>;
    // Badges and emblems have a second slot — clear whichever slot held the deleted item.
    const colsToCheck =
      data.kind === "badge"
        ? [col, "badge_id_2"]
        : data.kind === "emblem"
          ? [col, "emblem_id_2"]
          : [col];
    const activeCols = colsToCheck.filter((c) => eqRow[c] === data.itemId);
    const wasActive = activeCols.length > 0;
    if (wasActive) {
      const patch: Record<string, string | null> = { user_id: userId };
      for (const c of activeCols) patch[c] = null;
      await supabaseAdmin
        .from("user_equipped")
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .upsert(patch as any, { onConflict: "user_id" });
    }


    await supabaseAdmin
      .from("user_inventory")
      .delete()
      .eq("user_id", userId)
      .eq("kind", data.kind)
      .eq("item_id", data.itemId);
    // purchase_ledger is append-only history (audit 2026-12-25
    // #101): deleting an inventory item must not erase the Bank
    // feed or spent totals, including admin gift rows.

    if (data.itemId.startsWith("test_")) {
      const { data: stillOwned } = await supabaseAdmin
        .from("user_inventory")
        .select("id")
        .eq("item_id", data.itemId)
        .limit(1);
      if (!stillOwned || stillOwned.length === 0) {
        await supabaseAdmin.from("bmart_products").delete().eq("id", data.itemId);
      }
    }

    return { ok: true, wasActive };
  });
