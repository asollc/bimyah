import { supabaseAdmin } from "@/integrations/supabase/client.server";

/* For public list endpoints that admins also use to manage hidden
   rows: returns true only when the request carries a valid session
   for an admin. Everyone else (including signed-in non-admins) gets
   the public, hidden-filtered view (audit L89). */
export async function callerIsAdmin(): Promise<boolean> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const { createClient } = await import("@supabase/supabase-js");
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) return false;
    const authHeader = getRequest()?.headers?.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) return false;
    const token = authHeader.slice("Bearer ".length);
    if (!token) return false;
    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await supabase.auth.getClaims(token);
    const userId = data?.claims?.sub;
    if (error || !userId) return false;
    const { data: role } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    return !!role;
  } catch {
    return false;
  }
}
