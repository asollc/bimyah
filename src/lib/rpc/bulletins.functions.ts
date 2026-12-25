import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

async function assertAdmin(userId: string) {
  const { data } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  if (!data) throw new Response("Forbidden", { status: 403 });
}

/* Storage paths under bulletin-media referenced by a bulletin (its
   media_url plus any inline images), for cleanup on delete/replace
   so removed bulletin media stops being publicly reachable (L23). */
function bulletinMediaPaths(...texts: Array<string | null | undefined>): string[] {
  const paths = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(/\/bulletin-media\/([^"'\s)]+)/g)) {
      paths.add(decodeURIComponent(m[1]));
    }
  }
  return [...paths];
}

async function removeBulletinMedia(paths: string[]) {
  if (!paths.length) return;
  await supabaseAdmin.storage.from("bulletin-media").remove(paths).catch(() => {});
}

// ---------- User-facing ----------
// A bulletin is visible to a user when it is broadcast (no
// recipients) or targeted at them. This mirrors the RLS select
// policy; the service-role queries below must apply it themselves
// or targeted bulletins leak to every signed-in user.
function visibleTo(
  row: { recipient_user_ids?: string[] | null },
  userId: string,
): boolean {
  const recipients = row.recipient_user_ids ?? [];
  return recipients.length === 0 || recipients.includes(userId);
}

async function bulletinVisibleTo(id: string, userId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("bulletins")
    .select("recipient_user_ids")
    .eq("id", id)
    .maybeSingle();
  return !!data && visibleTo(data, userId);
}

export const listMyBulletins = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { userId } = context;
    const [bulletinsRes, readsRes, hidesRes] = await Promise.all([
      supabaseAdmin
        .from("bulletins")
        .select("id, title, content_html, media_url, created_at, author_id, recipient_user_ids")
        .order("created_at", { ascending: false })
        .limit(200),
      supabaseAdmin.from("bulletin_reads").select("bulletin_id").eq("user_id", userId),
      supabaseAdmin.from("bulletin_hides").select("bulletin_id").eq("user_id", userId),
    ]);
    const reads = new Set((readsRes.data ?? []).map((r) => r.bulletin_id));
    const hides = new Set((hidesRes.data ?? []).map((r) => r.bulletin_id));
    const rows = (bulletinsRes.data ?? [])
      .filter((b) => visibleTo(b, userId) && !hides.has(b.id))
      .map(({ recipient_user_ids: _recipients, ...b }) => ({
        ...b,
        read: reads.has(b.id),
      }));
    return { rows, unread: rows.filter((r) => !r.read).length };
  });

const idSchema = z.object({ id: z.string().uuid() });

export const markBulletinRead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => idSchema.parse(d))
  .handler(async ({ context, data }) => {
    if (!(await bulletinVisibleTo(data.id, context.userId))) return { ok: true };
    await supabaseAdmin
      .from("bulletin_reads")
      .upsert({ user_id: context.userId, bulletin_id: data.id }, { onConflict: "user_id,bulletin_id" });
    return { ok: true };
  });

export const markAllBulletinsRead = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data: bulletins } = await supabaseAdmin
      .from("bulletins")
      .select("id, recipient_user_ids");
    const visible = (bulletins ?? []).filter((b) => visibleTo(b, context.userId));
    if (!visible.length) return { ok: true };
    await supabaseAdmin
      .from("bulletin_reads")
      .upsert(
        visible.map((b) => ({ user_id: context.userId, bulletin_id: b.id })),
        { onConflict: "user_id,bulletin_id" },
      );
    return { ok: true };
  });

export const hideBulletin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => idSchema.parse(d))
  .handler(async ({ context, data }) => {
    if (!(await bulletinVisibleTo(data.id, context.userId))) return { ok: true };
    await supabaseAdmin
      .from("bulletin_hides")
      .upsert({ user_id: context.userId, bulletin_id: data.id }, { onConflict: "user_id,bulletin_id" });
    return { ok: true };
  });

const idsSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) });
export const hideBulletins = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => {
    // Reject oversized arrays before zod walks every element and
    // accumulates an issue per failure (audit 2026-12-18 #92).
    const ids = (d as { ids?: unknown })?.ids;
    if (Array.isArray(ids) && ids.length > 500) {
      throw new Error("Too many bulletins.");
    }
    return idsSchema.parse(d);
  })
  .handler(async ({ context, data }) => {
    const { data: bulletins } = await supabaseAdmin
      .from("bulletins")
      .select("id, recipient_user_ids")
      .in("id", data.ids);
    const visibleIds = (bulletins ?? [])
      .filter((b) => visibleTo(b, context.userId))
      .map((b) => b.id);
    if (!visibleIds.length) return { ok: true };
    await supabaseAdmin
      .from("bulletin_hides")
      .upsert(
        visibleIds.map((id) => ({ user_id: context.userId, bulletin_id: id })),
        { onConflict: "user_id,bulletin_id" },
      );
    return { ok: true };
  });

// ---------- Admin ----------
export const adminListBulletins = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const { data } = await supabaseAdmin
      .from("bulletins")
      .select("id, title, content_html, media_url, created_at, updated_at")
      .order("created_at", { ascending: false })
      .limit(500);
    return { rows: data ?? [] };
  });

const createSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content_html: z.string().min(1).max(50_000),
  media_url: z.string().url().nullable().optional(),
});
export const adminCreateBulletin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => createSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { error } = await supabaseAdmin.from("bulletins").insert({
      title: data.title,
      content_html: data.content_html,
      media_url: data.media_url ?? null,
      author_id: context.userId,
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

const updateSchema = createSchema.extend({ id: z.string().uuid() });
export const adminUpdateBulletin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => updateSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { data: before } = await supabaseAdmin
      .from("bulletins")
      .select("media_url, content_html")
      .eq("id", data.id)
      .maybeSingle();
    const { error } = await supabaseAdmin
      .from("bulletins")
      .update({
        title: data.title,
        content_html: data.content_html,
        media_url: data.media_url ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.id);
    if (error) throw new Error(error.message);
    const stillUsed = new Set(bulletinMediaPaths(data.media_url, data.content_html));
    await removeBulletinMedia(
      bulletinMediaPaths(before?.media_url, before?.content_html).filter((x) => !stillUsed.has(x)),
    );
    return { ok: true };
  });

export const adminDeleteBulletin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => idSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const { data: before } = await supabaseAdmin
      .from("bulletins")
      .select("media_url, content_html")
      .eq("id", data.id)
      .maybeSingle();
    // Delete the bulletin row first: reads/hides cascade from it, so a
    // failed delete cannot resurrect hidden/read state (audit L91).
    const { error } = await supabaseAdmin.from("bulletins").delete().eq("id", data.id);
    if (error) throw new Error(error.message);
    await removeBulletinMedia(bulletinMediaPaths(before?.media_url, before?.content_html));
    return { ok: true };
  });

const uploadSchema = z.object({
  filename: z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),
  // ~10 MB decoded, capped before Buffer.from runs.
  content_base64: z.string().min(1).max(14_000_000),
  content_type: z.enum([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "video/mp4",
    "video/webm",
  ]),
});
export const adminUploadBulletinMedia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => uploadSchema.parse(d))
  .handler(async ({ context, data }) => {
    await assertAdmin(context.userId);
    const buffer = Buffer.from(data.content_base64, "base64");
    if (buffer.byteLength > 10 * 1024 * 1024) throw new Error("File too large (max 10 MB)");
    // Sniff magic bytes against the declared type and use a random
    // object name (audit 2026-12-25 primitive): the bucket is
    // public, so a predictable timestamp name plus a spoofed
    // content type must not plant a scriptable file.
    const head = buffer.subarray(0, 16);
    const ascii = (from: number, to: number) =>
      head.subarray(from, to).toString("ascii");
    const sniffOk =
      (data.content_type === "image/png" &&
        head[0] === 0x89 && ascii(1, 4) === "PNG") ||
      (data.content_type === "image/jpeg" &&
        head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ||
      (data.content_type === "image/webp" &&
        ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") ||
      (data.content_type === "image/gif" && ascii(0, 4) === "GIF8") ||
      (data.content_type === "video/mp4" && ascii(4, 8) === "ftyp") ||
      (data.content_type === "video/webm" &&
        head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3);
    if (!sniffOk) throw new Error("That file does not match its declared type.");
    const ext =
      data.content_type === "image/jpeg"
        ? "jpg"
        : data.content_type.split("/")[1];
    const path = `${context.userId}/${crypto.randomUUID()}.${ext}`;
    const { error } = await supabaseAdmin.storage
      .from("bulletin-media")
      .upload(path, buffer, { upsert: false, contentType: data.content_type });
    if (error) throw new Error(error.message);
    const { data: pub } = supabaseAdmin.storage.from("bulletin-media").getPublicUrl(path);
    return { url: pub.publicUrl };
  });
