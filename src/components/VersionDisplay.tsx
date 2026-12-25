import { isDiscordActivity } from "@/discord/detection";
import { APP_VERSION } from "@/version";

/**
 * Version display in normal page flow, centered below the home
 * footer. It used to be fixed to the viewport bottom, which put it
 * behind the social icon row on phone portrait (2026-12-24).
 * Discord: "disv: {hash}"
 * Regular site: "v{hash}"
 */
export function VersionDisplay() {
  const text = isDiscordActivity() ? `disv: ${APP_VERSION}` : `v${APP_VERSION}`;
  return (
    <div
      className="pointer-events-none relative z-[100] select-none text-center text-[10px] font-mono text-white/40"
      aria-hidden="true"
    >
      {text}
    </div>
  );
}
