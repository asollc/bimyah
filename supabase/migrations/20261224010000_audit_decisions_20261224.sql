-- Audit decisions submitted by Ronya 2026-12-24 (items 14, 17, 19).
--
-- 14. Rehost token: a host who reconnects in a new anonymous session
--     can resume their own room by presenting a high-entropy token
--     issued at room creation. Only the SHA-256 hash is stored, bound
--     to the room row and the host seat, expiring with the room, and
--     rotated on every successful host (re)entry. Silence alone still
--     never transfers a room, so the takeover hole closed on
--     2026-12-18 stays closed.
-- 17. Discord entitlement reconciliation: subscriptions gain
--     discord_user_id so holders who unlinked can still be
--     reconciled, and a daily pg_cron job asks the Worker endpoint to
--     reconcile Discord-source B+ against Discord itself. The shared
--     secret lives in Supabase Vault (name below) and as the Worker
--     secret ENTITLEMENT_RECONCILE_SECRET; neither value is in this
--     file. pg_cron is the existing Bimyah scheduling infrastructure
--     (anon cleanup, room cleanup, queued B+, share retention) and
--     cadence is the trigger: no judgment is needed per run.
-- 19. Share proof: screenshot share claims record the submitted
--     post link, platform, and verification status. The award is
--     gated server-side on automatic public verification, or on
--     manual review approval for platforms that cannot be verified
--     automatically. One post link can only ever earn once.

-- ===== 14. Rehost token storage =====
alter table public.game_rooms
  add column if not exists rehost_token_hash text,
  add column if not exists rehost_token_expires_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.game_rooms'::regclass
       and conname = 'game_rooms_rehost_token_hash_format'
  ) then
    alter table public.game_rooms
      add constraint game_rooms_rehost_token_hash_format
      check (rehost_token_hash is null
             or rehost_token_hash ~ '^[0-9a-f]{64}$');
  end if;
end $$;

-- create_game_room gains the rehost token hash the host client
-- generated. The old 3-argument form is dropped first so PostgREST
-- named-argument calls resolve to exactly one function; the new
-- parameter has a default so older clients still work (they simply
-- get no rehost token until they update).
drop function if exists public.create_game_room(text, text, text);

create or replace function public.create_game_room(
  p_code text, p_host_seat text, p_token_hash text,
  p_rehost_token_hash text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_have_room boolean := false;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or (p_host_seat is not null and p_host_seat !~ '^[A-Za-z0-9_-]{1,64}$')
     or (p_token_hash is not null and length(p_token_hash) > 128)
     or (p_rehost_token_hash is not null
         and p_rehost_token_hash !~ '^[0-9a-f]{64}$') then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  perform pg_advisory_xact_lock(hashtext('room-create:' || auth.uid()::text));
  perform pg_advisory_xact_lock(hashtext('room:' || p_code));
  if to_regclass('public.discord_games') is not null then
    declare v_discord boolean;
    begin
      execute 'select exists (select 1 from public.discord_games where code = $1)'
        into v_discord using p_code;
      if v_discord then
        return jsonb_build_object('ok', false, 'reason', 'taken');
      end if;
    end;
  end if;
  delete from public.game_rooms where code = p_code and expires_at <= now();
  select * into v_room from public.game_rooms where code = p_code for update;
  if found then
    if v_room.host_uid <> auth.uid() then
      -- Host silence never transfers ownership. A different session
      -- must present the rehost token via rehost_game_room, or wait
      -- for expiry.
      return jsonb_build_object('ok', false, 'reason', 'taken');
    end if;
    if v_room.created_at < now() - interval '24 hours' then
      delete from public.game_rooms where code = p_code;
      delete from public.game_match_results where code = p_code;
    else
      update public.game_rooms
        set updated_at = now(),
            expires_at = least(now() + interval '6 hours',
                               created_at + interval '24 hours'),
            host_seat_id = coalesce(p_host_seat, host_seat_id),
            rehost_token_hash = coalesce(p_rehost_token_hash,
                                         rehost_token_hash),
            rehost_token_expires_at = case
              when p_rehost_token_hash is not null
              then least(now() + interval '6 hours',
                         created_at + interval '24 hours')
              else rehost_token_expires_at end
        where code = p_code
        returning * into v_room;
      v_have_room := true;
    end if;
  end if;
  if not v_have_room then
    if (select count(*) from public.game_rooms
         where host_uid = auth.uid() and expires_at > now()) >= 3 then
      return jsonb_build_object('ok', false, 'reason', 'too_many_rooms');
    end if;
    if not public.check_rate_limit(
         'room-create:' || auth.uid()::text, 30, 3600) then
      return jsonb_build_object('ok', false, 'reason', 'rate_limited');
    end if;
    delete from public.game_match_results where code = p_code;
    insert into public.game_rooms
      (code, host_uid, host_seat_id,
       rehost_token_hash, rehost_token_expires_at)
    values
      (p_code, auth.uid(), p_host_seat, p_rehost_token_hash,
       case when p_rehost_token_hash is not null
            then now() + interval '6 hours' else null end)
    returning * into v_room;
  end if;
  insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
  values (p_code, auth.uid(), p_host_seat, 'host', p_token_hash)
  on conflict (code, auth_uid) do update
    set seat_id = excluded.seat_id, role = 'host',
        token_hash = excluded.token_hash, updated_at = now();
  return jsonb_build_object('ok', true, 'role', 'host',
                            'seat_id', p_host_seat,
                            'instance_id', v_room.instance_id);
end;
$$;

revoke all on function public.create_game_room(text, text, text, text)
  from public, anon;
grant execute on function public.create_game_room(text, text, text, text)
  to authenticated;

-- Resume a room from a new session with the rehost token. The token
-- is single-use in effect: a successful resume rotates it, so a
-- copied old token cannot take the room back. The old host member
-- row is removed so the previous session's member token stops
-- resolving as host.
create or replace function public.rehost_game_room(
  p_code text, p_host_seat text, p_token_hash text,
  p_rehost_token_hash text, p_new_rehost_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_expires timestamptz;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or p_host_seat is null or p_host_seat !~ '^[A-Za-z0-9_-]{1,64}$'
     or (p_token_hash is not null and length(p_token_hash) > 128)
     or p_rehost_token_hash is null
     or p_rehost_token_hash !~ '^[0-9a-f]{64}$'
     or p_new_rehost_token_hash is null
     or p_new_rehost_token_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if not public.check_rate_limit(
       'room-rehost:' || auth.uid()::text, 20, 3600) then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  perform pg_advisory_xact_lock(hashtext('room:' || p_code));
  select * into v_room from public.game_rooms
   where code = p_code and expires_at > now() for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_room.host_seat_id is distinct from p_host_seat then
    return jsonb_build_object('ok', false, 'reason', 'taken');
  end if;
  if v_room.host_uid <> auth.uid() then
    if v_room.rehost_token_hash is null
       or v_room.rehost_token_hash <> p_rehost_token_hash
       or v_room.rehost_token_expires_at is null
       or v_room.rehost_token_expires_at <= now() then
      return jsonb_build_object('ok', false, 'reason', 'taken');
    end if;
  end if;
  if v_room.created_at < now() - interval '24 hours' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  v_expires := least(now() + interval '6 hours',
                     v_room.created_at + interval '24 hours');
  update public.game_rooms
    set host_uid = auth.uid(),
        updated_at = now(),
        expires_at = v_expires,
        rehost_token_hash = p_new_rehost_token_hash,
        rehost_token_expires_at = v_expires
    where code = p_code
    returning * into v_room;
  delete from public.game_room_members
   where code = p_code and role = 'host' and auth_uid <> auth.uid();
  insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
  values (p_code, auth.uid(), p_host_seat, 'host', p_token_hash)
  on conflict (code, auth_uid) do update
    set seat_id = excluded.seat_id, role = 'host',
        token_hash = excluded.token_hash, updated_at = now();
  return jsonb_build_object('ok', true, 'role', 'host',
                            'seat_id', p_host_seat,
                            'instance_id', v_room.instance_id);
end;
$$;

revoke all on function
  public.rehost_game_room(text, text, text, text, text)
  from public, anon;
grant execute on function
  public.rehost_game_room(text, text, text, text, text)
  to authenticated;

-- ===== 17. Discord entitlement reconciliation =====
alter table public.subscriptions
  add column if not exists discord_user_id text;

create index if not exists subscriptions_discord_reconcile_idx
  on public.subscriptions (source, status, discord_user_id)
  where source = 'discord';

update public.subscriptions s
   set discord_user_id = l.discord_user_id
  from public.discord_links l
 where s.source = 'discord'
   and s.discord_user_id is null
   and l.bimyah_user_id = s.user_id;

create or replace function public.request_discord_entitlement_reconciliation()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_secret text;
begin
  select decrypted_secret into v_secret
    from vault.decrypted_secrets
   where name = 'bimyah_entitlement_reconcile_secret'
   limit 1;
  if v_secret is null or v_secret = '' then
    return;
  end if;
  perform net.http_post(
    url := 'https://playbimyah.com/api/discord/reconcile-entitlements',
    body := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-reconcile-secret', v_secret),
    timeout_milliseconds := 55000);
end;
$$;

revoke all on function
  public.request_discord_entitlement_reconciliation()
  from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job
     where jobname = 'bimyah-discord-entitlement-reconcile';
    perform cron.schedule(
      'bimyah-discord-entitlement-reconcile',
      '17 5 * * *',
      'select public.request_discord_entitlement_reconciliation()');
  end if;
end $$;

-- ===== 19. Share proof =====
alter table public.screenshot_share_claims
  add column if not exists post_url text,
  add column if not exists post_platform text,
  add column if not exists verification_status text
    not null default 'legacy',
  add column if not exists verified_at timestamptz,
  add column if not exists reviewed_by uuid,
  add column if not exists reviewed_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.screenshot_share_claims'::regclass
       and conname = 'screenshot_share_claims_status_check'
  ) then
    alter table public.screenshot_share_claims
      add constraint screenshot_share_claims_status_check
      check (verification_status in
        ('legacy', 'verified', 'pending_review', 'rejected'));
  end if;
end $$;

create unique index if not exists screenshot_share_claims_post_url_uidx
  on public.screenshot_share_claims (post_url)
  where post_url is not null;

create index if not exists screenshot_share_claims_pending_idx
  on public.screenshot_share_claims (verification_status, created_at)
  where verification_status = 'pending_review';
