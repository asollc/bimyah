import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { callerIsAdmin } from "@/lib/server/optionalAdmin";

async function assertAdmin(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (error) throw new Error("Role check failed");
  if (!data) throw new Response("Forbidden", { status: 403 });
}

const CURRENCIES = ["bimbucks", "bimbits"] as const;
const CATEGORIES = ["cards", "victory", "titles", "backgrounds", "tabletops", "badges", "emblems"] as const;
const DECOR_KINDS = [
  "card_back",
  "title",
  "badge",
  "emblem",
  "victory",
  "background",
  "tabletop",
  "table_art",
] as const;

const upsertSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1).max(120).nullable().optional(),
  price: z.number().int().min(0).max(1_000_000).nullable().optional(),
  alt_price: z.number().int().min(0).max(1_000_000).nullable().optional(),
  currency: z.enum(CURRENCIES).nullable().optional(),
  category: z.string().min(1).max(60).regex(/^[a-z0-9_-]+$/).nullable().optional(),
  hidden: z.boolean().optional(),
  image_url: z.string().url().max(500).nullable().optional(),
  is_custom: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(10000).optional(),
  effect_type: z.string().min(1).max(50).regex(/^[a-z0-9_]+$/).nullable().optional(),
  kind: z.enum(DECOR_KINDS).nullable().optional(),
});

export const listBmartProducts = createServerFn({ method: "GET" }).handler(async () => {
  const { data, error } = await supabaseAdmin
    .from("bmart_products")
    .select("*")
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const rows = data ?? [];
  if (await callerIsAdmin()) return { rows };
  // Hidden products are admin-only information (audit L89), but a
  // hidden row also serves as the override that hides a built-in
  // shop item, so non-admins still get its id and hidden flag with
  // every other field stripped.
  return {
    rows: rows.map((r) =>
      r.hidden ? { id: r.id, hidden: true } : r,
    ) as typeof rows,
  };
});

export const upsertBmartProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => upsertSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const payload = { ...data, updated_at: new Date().toISOString() };
    const { error } = await supabaseAdmin.from("bmart_products").upsert(payload, { onConflict: "id" });
    if (error) throw new Error(error.message);
    // Saving a product resurrects it if it was purged before
    // (Ronya 2026-11-09: delete purges globally; re-adding undoes it).
    await supabaseAdmin.from("bmart_purged_items").delete().eq("id", data.id);
    return { ok: true };
  });

export const deleteBmartProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ id: z.string().min(1).max(100) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { error } = await supabaseAdmin.from("bmart_products").delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/**
 * Purge a product from the game globally (Ronya 2026-11-09: admin
 * deletes must purge, not hide). Removes the product row, every
 * player's inventory copy, every equipped reference, and the item's
 * purchase-ledger rows, then tombstones the id so built-in products
 * (which live in code) stay gone from the shop and the bots until
 * the id is saved again in the admin. Players who had it equipped
 * fall back to the default for that slot. The stored image file is
 * left in place (other surfaces may still reference the URL).
 */
export const purgeBmartProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ id: z.string().min(1).max(100) }).parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const id = data.id;

    // One transaction under a per-item lock (audit 2026-12-25
    // #158/#159): tombstone, product, inventory, ledger, and every
    // equipped reference clear together, and purchase_bmart_item
    // takes the same lock before its purged check, so a racing
    // purchase cannot resurrect the item after the sweep. The
    // per-column updates also clear rows past any read page cap.
    const { error } = await supabaseAdmin.rpc("purge_bmart_product" as never, {
      _id: id,
      _purged_by: context.userId,
    } as never);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const listPurgedBmartItems = createServerFn({ method: "GET" }).handler(async () => {
  const { data, error } = await supabaseAdmin
    .from("bmart_purged_items")
    .select("id")
    .order("purged_at", { ascending: true });
  if (error) throw new Error(error.message);
  return { ids: (data ?? []).map((r) => r.id as string) };
});

// ---------- Gift currency to a user ----------
const giftCurrencySchema = z.object({
  user_id: z.string().uuid(),
  currency: z.enum(CURRENCIES),
  amount: z.number().int().min(1).max(1_000_000),
  memo: z.string().trim().max(140).optional(),
});

export const giftUserCurrency = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => giftCurrencySchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const fnName = data.currency === "bimbucks" ? "credit_bimbucks" : "credit_bimbits";
    const { error } = await supabaseAdmin.rpc(fnName, {
      _user_id: data.user_id,
      _amount: data.amount,
    });
    if (error) throw new Error(error.message);

    const memo = data.memo?.trim();
    const itemName = memo && memo.length > 0 ? `Admin gift: ${memo}` : "Admin gift";
    await supabaseAdmin.from("purchase_ledger").insert({
      user_id: data.user_id,
      item_id: "admin_gift",
      item_name: itemName,
      currency: data.currency,
      price: data.amount,
      kind: null,
    });
    return { ok: true };
  });

// ---------- Category images ----------
const categoryImageSchema = z.object({
  id: z.enum(CATEGORIES),
  image_url: z.string().url().max(500).nullable(),
});

export const listBmartCategoryImages = createServerFn({ method: "GET" }).handler(async () => {
  const { data, error } = await supabaseAdmin
    .from("bmart_category_images")
    .select("id, image_url");
  if (error) throw new Error(error.message);
  return { rows: (data ?? []) as { id: string; image_url: string | null }[] };
});

export const upsertBmartCategoryImage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => categoryImageSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { error } = await supabaseAdmin
      .from("bmart_category_images")
      .upsert({ id: data.id, image_url: data.image_url, updated_at: new Date().toISOString() }, { onConflict: "id" });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

// ---------- Bmart text overrides ----------
const textUpsertSchema = z.object({
  key: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.-]+$/),
  value: z.string().min(0).max(500),
});

export const listBmartText = createServerFn({ method: "GET" }).handler(async () => {
  const { data, error } = await supabaseAdmin
    .from("bmart_text")
    .select("key, value");
  if (error) throw new Error(error.message);
  return { rows: (data ?? []) as { key: string; value: string }[] };
});

export const upsertBmartText = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => textUpsertSchema.parse(d))
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);
    const { error } = await supabaseAdmin
      .from("bmart_text")
      .upsert({ key: data.key, value: data.value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) throw new Error(error.message);
    return { ok: true };
  });
