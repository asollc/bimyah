import { supabase } from "@/integrations/supabase/client";

/* Shared push big-image upload (Creator Shout rules): raster image
   files only (no SVG, which is scriptable when served from the public
   bucket), 2 MB max, stored in the public push-images bucket. The
   extension and content type come from the validated MIME type, never
   from the file name. Used by the admin Push tab and the bell's admin
   Send push form. */
const RASTER_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export async function uploadPushImageFile(file: File): Promise<string> {
  const ext = RASTER_TYPES[file.type];
  if (!ext) throw new Error("Pick a PNG, JPEG, WebP or GIF image.");
  if (file.size > 2 * 1024 * 1024) throw new Error("Image must be under 2MB.");
  const path = `push-${Date.now()}.${ext}`;
  const { error } = await supabase.storage
    .from("push-images")
    .upload(path, file, { contentType: file.type, upsert: false });
  if (error) throw new Error(error.message);
  const { data } = supabase.storage.from("push-images").getPublicUrl(path);
  return data.publicUrl;
}
