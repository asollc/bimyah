import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { checkRateLimit } from "@/lib/server/rateLimit";

const reportSchema = z.object({
  route: z.string().max(200).nullable(),
  errorName: z.string().max(200).nullable(),
  errorMessage: z.string().max(1000).nullable(),
  errorStack: z.string().max(8000).nullable(),
  userAgent: z.string().max(300).nullable(),
});

/** Strip capability tokens before storage or forwarding (audit
 * 2026-12-18 #113): the route keeps only its pathname, and token-like
 * query parameters anywhere in the report text are redacted. The
 * client already sends pathname only; this is the second layer for
 * older clients and tokens embedded in error messages or stacks. */
function redactReportText(s: string | null): string | null {
  if (!s) return s;
  return s.replace(
    /([?&](?:token|code|access_token|refresh_token|api_key|apikey|secret|password)=)[^&\s"'<>]+/gi,
    "$1[redacted]",
  );
}
function redactRoute(route: string | null): string | null {
  if (!route) return route;
  return route.split(/[?#]/)[0].slice(0, 200);
}

/** Insert a bug report and ping Gigi instantly via Discord webhook.
 *  The webhook posts to #admin_chat mentioning @Gigi, which the existing
 *  admin-chat-watch picks up within 3 minutes. Webhook URL lives in the
 *  SUPPORT_WEBHOOK_URL Worker secret. */
export const reportBugToSupport = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => reportSchema.parse(d))
  .handler(async ({ context, data }) => {
    const { supabase, userId } = context;
    if (!(await checkRateLimit(`bug-report:${userId}`, 5, 3600))) {
      throw new Error("Too many bug reports. Please wait a bit before sending another.");
    }

    const safeRoute = redactRoute(data.route);
    const safeErrorMessage = redactReportText(data.errorMessage);
    const { data: inserted, error } = await supabase
      .from("bug_reports")
      .insert({
        user_id: userId,
        route: safeRoute,
        error_name: data.errorName,
        error_message: safeErrorMessage,
        error_stack: redactReportText(data.errorStack),
        user_agent: data.userAgent,
        status: "new",
      })
      .select("id")
      .single();

    if (error) {
      throw new Error(`Could not save bug report: ${error.message}`);
    }

    const webhookUrl = process.env.SUPPORT_WEBHOOK_URL;
    if (webhookUrl) {
      // Escape Discord markdown as well as mentions (audit
      // 2026-12-18 #107): bug-report fields must not plant clickable
      // links or spoofed formatting in the admin channel. Newlines
      // collapse so a field cannot fake extra summary lines.
      const clean = (s: string) =>
        s
          .replace(/[@<>]/g, "")
          .replace(/\s*\n\s*/g, " ")
          .replace(/([\\`*_~|[\]()#])/g, "\\$1");
      const summary = [
        `<@1553122049747066981> **New bug report** (${inserted.id.slice(0, 8)})`,
        `Route: ${clean(safeRoute ?? "unknown")}`,
        `Error: ${clean(data.errorName ?? "unknown")}: ${clean((safeErrorMessage ?? "").slice(0, 300))}`,
        `User: ${userId.slice(0, 8)}`,
      ].join("\n");
      try {
        await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: summary,
            allowed_mentions: { parse: [], users: ["1553122049747066981"] },
          }),
        });
      } catch {
        // Webhook failure should not fail the report itself
      }
    }

    return { ok: true, id: inserted.id };
  });
