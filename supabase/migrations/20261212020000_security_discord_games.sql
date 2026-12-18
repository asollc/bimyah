-- Security audit 2026-12-12, finding 13: host capability for Discord games.
-- POST /api/discord/game create mints a random host secret and stores only
-- its SHA-256 hash here; update/getIntents/destroy require the secret.
-- Existing rows keep a null hash (legacy code-only) and are ephemeral.
-- discord_games was created outside migrations, so guard on its existence.

do $$
begin
  if to_regclass('public.discord_games') is not null then
    alter table public.discord_games
      add column if not exists host_secret_hash text;
  end if;
end $$;
