-- 2026-12-21 watch_pings: hook detectors for bimyah-bug-watch and
-- bimyah-auto-roles-sweep (converted from frequent agent crons).
-- No PII: kind + timestamps only. Anon may select (detector), triggers insert.
create table if not exists public.watch_pings (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  created_at timestamptz not null default now(),
  handled boolean not null default false
);
create index if not exists watch_pings_kind_handled_idx
  on public.watch_pings (kind, handled, created_at);
alter table public.watch_pings enable row level security;
grant select on public.watch_pings to anon, authenticated;
grant select, insert, update, delete on public.watch_pings to service_role;
drop policy if exists "watch_pings anon select" on public.watch_pings;
create policy "watch_pings anon select" on public.watch_pings
  for select to anon using (true);

create or replace function public.watch_ping_bug_report()
returns trigger language plpgsql security definer set search_path to 'public'
as $$ begin
  insert into public.watch_pings (kind) values ('bimyah-bug');
  return NEW;
end $$;
revoke all on function public.watch_ping_bug_report() from public, anon, authenticated;
grant execute on function public.watch_ping_bug_report() to service_role;
drop trigger if exists trg_watch_ping_bug_report on public.bug_reports;
create trigger trg_watch_ping_bug_report
  after insert on public.bug_reports
  for each row execute function public.watch_ping_bug_report();

create or replace function public.watch_ping_link_change()
returns trigger language plpgsql security definer set search_path to 'public'
as $$ begin
  insert into public.watch_pings (kind) values ('bimyah-link');
  return coalesce(NEW, OLD);
end $$;
revoke all on function public.watch_ping_link_change() from public, anon, authenticated;
grant execute on function public.watch_ping_link_change() to service_role;
drop trigger if exists trg_watch_ping_discord_link on public.discord_links;
create trigger trg_watch_ping_discord_link
  after insert or delete on public.discord_links
  for each row execute function public.watch_ping_link_change();
drop trigger if exists trg_watch_ping_yapin_link on public.yapin_links;
create trigger trg_watch_ping_yapin_link
  after insert or delete on public.yapin_links
  for each row execute function public.watch_ping_link_change();

do $$ begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public'
                   and tablename = 'watch_pings') then
    alter publication supabase_realtime add table public.watch_pings;
  end if;
end $$;
