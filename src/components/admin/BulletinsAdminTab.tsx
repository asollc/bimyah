import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { toast } from "sonner";
import { Bold, Italic, Underline, List, ListOrdered, Link2, Image as ImageIcon, Code, Trash2, Pencil, Plus } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { MemberPicker, type MemberOption } from "@/components/admin/MemberPicker";
import { adminListMembers, adminSendBulletinPush } from "@/lib/rpc/push.functions";

const FONTS = [
  "Inter, sans-serif",
  "Georgia, serif",
  "'Courier New', monospace",
  "Impact, sans-serif",
  "'Comic Sans MS', cursive",
  "'Times New Roman', serif",
];
const SIZES = ["1", "2", "3", "4", "5", "6", "7"];



/* Media upload validation (audit 2026-12-25 #68): extension and
 * content type come from this allowlist, never from the file name
 * or supplied MIME type, so scriptable SVG/HTML cannot be served
 * from the public bulletin-media origin. */
const BULLETIN_MEDIA_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};
function validatedBulletinMedia(file: { type: string; size: number }): {
  ext: string;
  contentType: string;
} {
  const ext = BULLETIN_MEDIA_TYPES[file.type];
  if (!ext) {
    throw new Error("Only PNG, JPEG, WebP, GIF, MP4, WebM, or MOV media can be uploaded");
  }
  if (file.size > 10 * 1024 * 1024) throw new Error("File too large (max 10 MB)");
  return { ext, contentType: file.type };
}

/* Storage paths under bulletin-media referenced by a bulletin (its
   media_url plus inline images). Deleting or replacing a bulletin
   must remove these objects or the public URLs keep working for
   anyone who saved them (audit 2026-12-18 #68), matching the
   server-side cleanup in bulletins.functions.ts. */
function bulletinMediaPaths(...texts: Array<string | null | undefined>): string[] {
  const paths = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(/\/bulletin-media\/([^"'\s)]+)/g)) {
      try {
        paths.add(decodeURIComponent(m[1]));
      } catch {
        paths.add(m[1]);
      }
    }
  }
  return [...paths];
}

async function removeBulletinMedia(paths: string[]): Promise<boolean> {
  if (!paths.length) return true;
  const { error } = await supabase.storage.from("bulletin-media").remove(paths);
  return !error;
}

/* Narrowing a bulletin's recipients while keeping its media would
   leave the old public URL working for people who were just
   removed. Copy each referenced object to a fresh path, rewrite
   the references, and let the caller delete the old objects after
   the row update lands. */
async function rotateBulletinMedia(
  mediaUrl: string | null,
  contentHtml: string,
  userId: string,
): Promise<{ mediaUrl: string | null; contentHtml: string; newPaths: string[] }> {
  const oldPaths = bulletinMediaPaths(mediaUrl, contentHtml);
  let nextMediaUrl = mediaUrl;
  let nextHtml = contentHtml;
  const newPaths: string[] = [];
  for (const oldPath of oldPaths) {
    const { data: blob, error: downloadError } = await supabase.storage
      .from("bulletin-media")
      .download(oldPath);
    if (downloadError || !blob) {
      await removeBulletinMedia(newPaths);
      throw new Error("Could not rotate bulletin media. Nothing was saved.");
    }
    const base = oldPath.split("/").pop() ?? "media";
    const newPath = `${userId}/${crypto.randomUUID()}_${base}`;
    const { error: uploadError } = await supabase.storage
      .from("bulletin-media")
      .upload(newPath, blob, {
        upsert: false,
        // Never re-host a scriptable legacy type (audit #68).
        contentType: BULLETIN_MEDIA_TYPES[blob.type] ? blob.type : "application/octet-stream",
      });
    if (uploadError) {
      await removeBulletinMedia(newPaths);
      throw new Error("Could not rotate bulletin media. Nothing was saved.");
    }
    newPaths.push(newPath);
    const from = `/bulletin-media/${oldPath}`;
    const to = `/bulletin-media/${newPath}`;
    if (nextMediaUrl) nextMediaUrl = nextMediaUrl.split(from).join(to);
    nextHtml = nextHtml.split(from).join(to);
  }
  return { mediaUrl: nextMediaUrl, contentHtml: nextHtml, newPaths };
}

type Row = {
  id: string;
  title: string;
  content_html: string;
  media_url: string | null;
  recipient_user_ids: string[] | null;
  created_at: string;
};

export function BulletinsAdminTab() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Row | null>(null);
  const [showEditor, setShowEditor] = useState(false);
  const [members, setMembers] = useState<MemberOption[]>([]);
  const listMembers = useServerFn(adminListMembers);

  const refresh = async () => {
    setLoading(true);
    try {
      // Client-side; RLS "Admins can view all" policy allows admin reads.
      // recipient_user_ids is not selectable by signed-in users
      // (audit 2026-12-25 #133); admins merge it back from the
      // admin-only RPC.
      const [{ data, error }, recipientsRes] = await Promise.all([
        supabase
          .from("bulletins")
          .select("id, title, content_html, media_url, created_at, updated_at")
          .order("created_at", { ascending: false })
          .limit(500),
        supabase.rpc("admin_bulletin_recipients" as never),
      ]);
      if (error) throw new Error(error.message);
      const recipientsById = new Map(
        ((recipientsRes.data ?? []) as Array<{
          bulletin_id: string;
          recipient_user_ids: string[] | null;
        }>).map((r) => [r.bulletin_id, r.recipient_user_ids]),
      );
      setRows(
        ((data ?? []) as Array<Omit<Row, "recipient_user_ids">>).map((r) => ({
          ...r,
          recipient_user_ids: recipientsById.get(r.id) ?? null,
        })),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load bulletins");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    void (async () => {
      try {
        const j = await listMembers();
        setMembers(j.members as MemberOption[]);
      } catch {
        /* picker stays empty; blank still means everyone */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Bulletins</h2>
        <Button
          onClick={() => {
            setEditing(null);
            setShowEditor(true);
          }}
        >
          <Plus className="h-4 w-4" /> New bulletin
        </Button>
      </div>

      {showEditor && (
        <BulletinEditor
          initial={editing}
          members={members}
          onClose={() => setShowEditor(false)}
          onSaved={() => {
            setShowEditor(false);
            void refresh();
          }}
        />
      )}

      <Card className="overflow-hidden">
        {loading ? (
          <div className="p-6 text-sm text-muted-foreground">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="p-6 text-sm text-muted-foreground">No bulletins yet.</div>
        ) : (
          <ul className="divide-y">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{r.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {new Date(r.created_at).toLocaleString()} ·{" "}
                    {r.recipient_user_ids && r.recipient_user_ids.length
                      ? `${r.recipient_user_ids.length} ${r.recipient_user_ids.length === 1 ? "person" : "people"}`
                      : "Everyone"}
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setEditing(r);
                      setShowEditor(true);
                    }}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={async () => {
                      if (!confirm(`Delete "${r.title}"? This removes it for all users.`)) return;
                      try {
                        // Client-side; RLS admin policies allow these deletes.
                        const mediaPaths = bulletinMediaPaths(r.media_url, r.content_html);
                        await supabase.from("bulletin_reads").delete().eq("bulletin_id", r.id);
                        await supabase.from("bulletin_hides").delete().eq("bulletin_id", r.id);
                        const { error } = await supabase.from("bulletins").delete().eq("id", r.id);
                        if (error) throw new Error(error.message);
                        const mediaRemoved = await removeBulletinMedia(mediaPaths);
                        if (mediaRemoved) {
                          toast.success("Bulletin deleted");
                        } else {
                          toast.error("Bulletin deleted, but its media could not be removed from storage.");
                        }
                        void refresh();
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : "Delete failed");
                      }
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function BulletinEditor({
  initial,
  members,
  onClose,
  onSaved,
}: {
  initial: Row | null;
  members: MemberOption[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [mediaUrl, setMediaUrl] = useState<string | null>(initial?.media_url ?? null);
  const [recipientIds, setRecipientIds] = useState<string[]>(initial?.recipient_user_ids ?? []);
  const [confirmUntil, setConfirmUntil] = useState(0);
  const [confirmLabel, setConfirmLabel] = useState<string | null>(null);
  const [showHtml, setShowHtml] = useState(false);
  const [htmlText, setHtmlText] = useState(initial?.content_html ?? "");
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const editorRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inlineImgRef = useRef<HTMLInputElement>(null);
  const sendPushFn = useServerFn(adminSendBulletinPush);

  useEffect(() => {
    if (editorRef.current && !showHtml) {
      editorRef.current.innerHTML = htmlText;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHtml]);

  const exec = (cmd: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(cmd, false, value);
    if (editorRef.current) setHtmlText(editorRef.current.innerHTML);
  };

  const onInput = () => {
    if (editorRef.current) setHtmlText(editorRef.current.innerHTML);
  };

  const handleUpload = async (file: File, asInline: boolean) => {
    setUploading(true);
    try {
      const { ext, contentType } = validatedBulletinMedia(file);
      // Client-side upload; storage RLS "Admins upload bulletin media" allows admin writes.
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not signed in");
      // Unguessable object name (audit #146): for recipient-targeted
      // bulletins the public URL is the only access control.
      const path = `${user.id}/${crypto.randomUUID()}.${ext}`;
      const { error } = await supabase.storage
        .from("bulletin-media")
        .upload(path, file, { upsert: false, contentType });
      if (error) throw new Error(error.message);
      const { data: pub } = supabase.storage.from("bulletin-media").getPublicUrl(path);
      const url = pub.publicUrl;
      if (asInline) {
        exec("insertImage", url);
      } else {
        setMediaUrl(url);
      }
      toast.success("Uploaded");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const save = async () => {
    const finalHtml = showHtml ? htmlText : (editorRef.current?.innerHTML ?? "");
    if (!title.trim()) {
      toast.error("Title required");
      return;
    }
    if (!finalHtml.trim()) {
      toast.error("Message required");
      return;
    }
    // Two-tap confirm on new posts: bulletins land in members' bells and
    // fire a push notification (Creator Shout parity). Edits skip the push.
    if (!initial && Date.now() > confirmUntil) {
      setConfirmUntil(Date.now() + 6000);
      setConfirmLabel(
        `Tap again to post to ${recipientIds.length ? `${recipientIds.length} ${recipientIds.length === 1 ? "person" : "people"}` : "everyone"}`,
      );
      setTimeout(() => setConfirmLabel(null), 6000);
      return;
    }
    setConfirmUntil(0);
    setConfirmLabel(null);
    setSaving(true);
    let rotatedPaths: string[] = [];
    try {
      let payload = { title: title.trim(), content_html: finalHtml, media_url: mediaUrl };
      // Client-side; RLS admin policies allow these writes.
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not signed in");
      if (initial) {
        const beforeRecipients = initial.recipient_user_ids ?? [];
        const narrowed =
          (beforeRecipients.length === 0 && recipientIds.length > 0) ||
          beforeRecipients.some((id) => !recipientIds.includes(id));
        if (narrowed) {
          const rotated = await rotateBulletinMedia(
            payload.media_url,
            payload.content_html,
            user.id,
          );
          payload = {
            title: payload.title,
            content_html: rotated.contentHtml,
            media_url: rotated.mediaUrl,
          };
          rotatedPaths = rotated.newPaths;
        }
        const { error } = await supabase
          .from("bulletins")
          .update({
            title: payload.title,
            content_html: payload.content_html,
            media_url: payload.media_url ?? null,
            recipient_user_ids: recipientIds,
            updated_at: new Date().toISOString(),
          })
          .eq("id", initial.id);
        if (error) {
          await removeBulletinMedia(rotatedPaths);
          throw new Error(error.message);
        }
        rotatedPaths = [];
        // Remove media the edit replaced, dropped, or rotated away
        // from, so old public URLs stop working.
        const stillUsed = new Set(
          bulletinMediaPaths(payload.media_url, payload.content_html),
        );
        const mediaRemoved = await removeBulletinMedia(
          bulletinMediaPaths(initial.media_url, initial.content_html).filter(
            (path) => !stillUsed.has(path),
          ),
        );
        if (mediaRemoved) {
          toast.success("Bulletin updated");
        } else {
          toast.error("Bulletin updated, but replaced media could not be removed from storage.");
        }
      } else {
        const { data: created, error } = await supabase
          .from("bulletins")
          .insert({
            title: payload.title,
            content_html: payload.content_html,
            media_url: payload.media_url ?? null,
            recipient_user_ids: recipientIds,
            author_id: user.id,
          })
          .select("id")
          .single();
        if (error) throw new Error(error.message);
        // Every new bulletin fires a push with a deep link back to it, to
        // the same recipients (or everyone), like Creator Shout. The copy
        // comes from the bulletin.posted template (Admin > Push > Alerts).
        let pushNote = "";
        try {
          if (!created?.id) throw new Error("No bulletin id");
          await sendPushFn({
            data: {
              bulletin_id: created.id,
              subject: payload.title,
              user_ids: recipientIds.length ? recipientIds : undefined,
            },
          });
          pushNote = " Notification sent.";
        } catch {
          pushNote = " (Notification failed.)";
        }
        toast.success(`Bulletin posted to ${recipientIds.length ? `${recipientIds.length} people` : "everyone"}.${pushNote}`);
      }
      onSaved();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="space-y-3 p-4">
      <Input
        placeholder="Subject / title"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        maxLength={200}
      />

      <div>
        <label className="mb-1 block text-sm font-medium">To</label>
        <MemberPicker
          members={members}
          selected={recipientIds}
          onChange={setRecipientIds}
          placeholder="Search members… (blank = everyone)"
          emptyHint="No members match that search."
        />
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-1 rounded border bg-muted/30 p-1">
        <ToolBtn onClick={() => exec("bold")} title="Bold"><Bold className="h-3.5 w-3.5" /></ToolBtn>
        <ToolBtn onClick={() => exec("italic")} title="Italic"><Italic className="h-3.5 w-3.5" /></ToolBtn>
        <ToolBtn onClick={() => exec("underline")} title="Underline"><Underline className="h-3.5 w-3.5" /></ToolBtn>
        <ToolBtn onClick={() => exec("insertUnorderedList")} title="Bulleted list"><List className="h-3.5 w-3.5" /></ToolBtn>
        <ToolBtn onClick={() => exec("insertOrderedList")} title="Numbered list"><ListOrdered className="h-3.5 w-3.5" /></ToolBtn>
        <ToolBtn
          onClick={() => {
            const url = prompt("Link URL");
            if (url) exec("createLink", url);
          }}
          title="Link"
        >
          <Link2 className="h-3.5 w-3.5" />
        </ToolBtn>
        <select
          className="h-7 rounded border bg-background px-1 text-xs"
          onChange={(e) => {
            if (e.target.value) exec("fontName", e.target.value);
            e.target.value = "";
          }}
          defaultValue=""
        >
          <option value="" disabled>Font</option>
          {FONTS.map((f) => <option key={f} value={f}>{f.split(",")[0].replace(/['"]/g, "")}</option>)}
        </select>
        <select
          className="h-7 rounded border bg-background px-1 text-xs"
          onChange={(e) => {
            if (e.target.value) exec("fontSize", e.target.value);
            e.target.value = "";
          }}
          defaultValue=""
        >
          <option value="" disabled>Size</option>
          {SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <label className="flex items-center gap-1 text-xs">
          <span>A</span>
          <input
            type="color"
            className="h-6 w-6 cursor-pointer rounded border bg-background"
            onChange={(e) => exec("foreColor", e.target.value)}
          />
        </label>
        <label className="flex items-center gap-1 text-xs">
          <span>BG</span>
          <input
            type="color"
            className="h-6 w-6 cursor-pointer rounded border bg-background"
            onChange={(e) => exec("hiliteColor", e.target.value)}
          />
        </label>
        <ToolBtn
          onClick={() => inlineImgRef.current?.click()}
          title="Insert inline image"
        >
          <ImageIcon className="h-3.5 w-3.5" />
        </ToolBtn>
        <input
          ref={inlineImgRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleUpload(f, true);
            e.target.value = "";
          }}
        />
        <ToolBtn
          onClick={() => {
            if (!showHtml && editorRef.current) setHtmlText(editorRef.current.innerHTML);
            setShowHtml((s) => !s);
          }}
          title="Toggle HTML source"
          active={showHtml}
        >
          <Code className="h-3.5 w-3.5" />
        </ToolBtn>
      </div>

      {/* Editor / HTML source */}
      {showHtml ? (
        <textarea
          value={htmlText}
          onChange={(e) => setHtmlText(e.target.value)}
          className="min-h-[240px] w-full rounded border bg-background p-2 font-mono text-xs"
          placeholder="<p>Raw HTML…</p>"
        />
      ) : (
        <div
          ref={editorRef}
          contentEditable
          onInput={onInput}
          className="bulletin-content min-h-[240px] w-full rounded border bg-background p-3 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
          suppressContentEditableWarning
          style={{ wordBreak: "break-word" }}
        />
      )}

      {/* Header media */}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
        >
          {uploading ? "Uploading…" : mediaUrl ? "Change header media" : "Attach header media"}
        </Button>
        {mediaUrl && (
          <>
            <a href={mediaUrl} target="_blank" rel="noreferrer" className="truncate text-xs underline">
              {mediaUrl.split("/").pop()}
            </a>
            <Button size="sm" variant="ghost" onClick={() => setMediaUrl(null)}>Remove</Button>
          </>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleUpload(f, false);
            e.target.value = "";
          }}
        />
      </div>
      {mediaUrl && (
        <img src={mediaUrl} alt="" className="max-h-48 rounded border object-contain" />
      )}

      <div className="flex justify-end gap-2 border-t pt-3">
        <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button onClick={save} disabled={saving}>
          {saving ? "Saving…" : (confirmLabel ?? (initial ? "Update" : "Post bulletin"))}
        </Button>
      </div>
    </Card>
  );
}

function ToolBtn({
  children,
  onClick,
  title,
  active,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      title={title}
      className={`flex h-7 w-7 items-center justify-center rounded transition ${
        active ? "bg-primary text-primary-foreground" : "hover:bg-muted"
      }`}
    >
      {children}
    </button>
  );
}
