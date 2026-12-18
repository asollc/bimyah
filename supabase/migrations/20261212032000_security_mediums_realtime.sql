-- Security audit 2026-12-12, mediums M15/M16 (realtime/game-integrity).
-- Discord game/intent rows never expired: abandoned rooms held their
-- 4-digit code forever and queued intents could replay into a future
-- room reusing the code. The API route now reaps rooms idle past 2h
-- (host heartbeats every minute), rejects intents for missing/stale
-- rooms, and clears the intent queue on create. This migration makes
-- the timestamps and indexes that reaping relies on explicit, and
-- adds a cleanup function that can be scheduled (pg_cron) or called
-- manually. discord_games/discord_intents were created outside
-- migrations, so every statement guards on existence.

do $$
begin
  if to_regclass('public.discord_games') is not null then
    alter table public.discord_games
      add column if not exists created_at timestamptz not null default now(),
      add column if not exists updated_at timestamptz not null default now();
    create index if not exists discord_games_updated_at_idx
      on public.discord_games (updated_at);
  end if;

  if to_regclass('public.discord_intents') is not null then
    alter table public.discord_intents
      add column if not exists created_at timestamptz not null default now();
    create index if not exists discord_intents_code_id_idx
      on public.discord_intents (code, id);
    create index if not exists discord_intents_created_at_idx
      on public.discord_intents (created_at);
  end if;

  if to_regclass('public.public_matches') is not null then
    -- Supports the null-host listing cap count and activity expiry.
    create index if not exists public_matches_host_activity_idx
      on public.public_matches (host_id, last_activity_at);
  end if;
end $$;

-- Reap abandoned Discord rooms, their queued intents, their guest
-- listings, and any orphan intents older than the room TTL. Mirrors
-- reapStaleGames in src/routes/api/discord/game.ts so scheduled runs
-- and on-create reaping agree. Returns rooms deleted.
create or replace function public.cleanup_stale_discord_games(
  ttl interval default interval '2 hours'
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  stale_codes text[];
  deleted_count integer := 0;
begin
  if to_regclass('public.discord_games') is null then
    return 0;
  end if;

  select coalesce(array_agg(code), '{}')
    into stale_codes
    from public.discord_games
   where updated_at < now() - ttl;

  if to_regclass('public.discord_intents') is not null then
    delete from public.discord_intents
     where code = any (stale_codes)
        or created_at < now() - ttl;
  end if;

  if to_regclass('public.public_matches') is not null then
    delete from public.public_matches
     where game_id = any (stale_codes)
       and host_id is null;
  end if;

  delete from public.discord_games where code = any (stale_codes);
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

revoke execute on function public.cleanup_stale_discord_games(interval)
  from public, anon, authenticated;
grant execute on function public.cleanup_stale_discord_games(interval)
  to service_role;

-- Optional scheduling (run manually once pg_cron is confirmed enabled
-- on the project; left commented so this migration cannot fail on
-- projects without the extension):
-- select cron.schedule(
--   'cleanup-stale-discord-games',
--   '*/15 * * * *',
--   $$select public.cleanup_stale_discord_games()$$
-- );
