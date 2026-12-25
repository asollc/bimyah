-- Security mediums, AUTH/IDENTITY/EMAIL/PUSH cluster (2026-12-12 audit).
-- Covers: M1 link-code confirmation, M12/M13/M20 push SSRF + row cap,
-- M26/M27 unlink revocation, M28 link-in-bio host, M31 email caps,
-- M41 redeem_yapin_link throttle (Discord twin included).
-- Code counterparts ship in the same change; apply this migration
-- with or before that deploy (preview RPCs and rate limits need it).

-- ------------------------------------------------------------------
-- Durable rate limiting (email caps M31, whitelist M17, push sync/
-- test). One row per allowed attempt, bucketed by key.
create table if not exists public.rate_limit_events (
  id bigint generated always as identity primary key,
  bucket_key text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_limit_events_key_time_idx
  on public.rate_limit_events (bucket_key, created_at desc);
alter table public.rate_limit_events enable row level security;
revoke all on public.rate_limit_events from public, anon, authenticated;
grant select, insert, delete on public.rate_limit_events to service_role;

create or replace function public.check_rate_limit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if p_key is null or p_limit is null or p_limit <= 0
     or p_window_seconds is null or p_window_seconds <= 0 then
    return false;
  end if;
  -- Serialize per bucket so parallel callers cannot all pass.
  perform pg_advisory_xact_lock(hashtext(p_key));
  select count(*) into v_count
    from public.rate_limit_events
   where bucket_key = p_key
     and created_at > now() - make_interval(secs => p_window_seconds);
  if v_count >= p_limit then
    return false;
  end if;
  insert into public.rate_limit_events (bucket_key) values (p_key);
  -- Opportunistic retention: nothing here needs to live past 8 days.
  delete from public.rate_limit_events
   where bucket_key = p_key
     and created_at < now() - interval '8 days';
  return true;
end;
$$;
revoke execute on function public.check_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer)
  to service_role;

create index if not exists email_send_log_template_recipient_idx
  on public.email_send_log (template_name, recipient_email, created_at desc);

-- ------------------------------------------------------------------
-- Link-code preview + redemption throttle (M1, M41).
create table if not exists public.link_redeem_attempts (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  platform text not null,
  created_at timestamptz not null default now()
);
create index if not exists link_redeem_attempts_user_time_idx
  on public.link_redeem_attempts (user_id, platform, created_at desc);
alter table public.link_redeem_attempts enable row level security;
revoke all on public.link_redeem_attempts from public, anon, authenticated;
grant select, insert, delete on public.link_redeem_attempts to service_role;

-- Returns true when this attempt may proceed (and records it).
create or replace function public.link_attempt_allowed(p_platform text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtext('link:' || p_platform || ':' || v_uid::text));
  select count(*) into v_count
    from public.link_redeem_attempts
   where user_id = v_uid
     and platform = p_platform
     and created_at > now() - interval '1 hour';
  if v_count >= 20 then
    return false;
  end if;
  insert into public.link_redeem_attempts (user_id, platform)
  values (v_uid, p_platform);
  delete from public.link_redeem_attempts
   where user_id = v_uid
     and created_at < now() - interval '7 days';
  return true;
end;
$$;
revoke execute on function public.link_attempt_allowed(text)
  from public, anon, authenticated;

-- Preview: resolve a code to the external username WITHOUT linking,
-- so the UI can ask "Link Discord user X?" first (M1).
create or replace function public.preview_discord_link(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.discord_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.link_attempt_allowed('discord') then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.discord_link_codes
    where code = upper(trim(p_code));
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'code_expired');
  end if;
  if exists (select 1 from public.discord_links where bimyah_user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'already_linked');
  end if;
  if exists (select 1 from public.discord_links where discord_user_id = v_code.discord_user_id) then
    return jsonb_build_object('ok', false, 'error', 'discord_taken');
  end if;
  return jsonb_build_object('ok', true, 'discord_username', v_code.discord_username);
end;
$$;
grant execute on function public.preview_discord_link(text) to authenticated;
revoke execute on function public.preview_discord_link(text) from public, anon;

create or replace function public.preview_yapin_link(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.yapin_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.link_attempt_allowed('yapin') then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.yapin_link_codes
    where code = upper(trim(p_code));
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'code_expired');
  end if;
  if exists (select 1 from public.yapin_links where bimyah_user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'already_linked');
  end if;
  if exists (select 1 from public.yapin_links where yapin_user_id = v_code.yapin_user_id) then
    return jsonb_build_object('ok', false, 'error', 'yapin_taken');
  end if;
  return jsonb_build_object('ok', true, 'yapin_username', v_code.yapin_username);
end;
$$;
grant execute on function public.preview_yapin_link(text) to authenticated;
revoke execute on function public.preview_yapin_link(text) from public, anon;

-- Redemption, same contract as before plus the attempt throttle.
create or replace function public.redeem_discord_link(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.discord_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.link_attempt_allowed('discord') then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.discord_link_codes
    where code = upper(trim(p_code))
    for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'code_expired');
  end if;
  if exists (select 1 from public.discord_links where bimyah_user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'already_linked');
  end if;
  if exists (select 1 from public.discord_links where discord_user_id = v_code.discord_user_id) then
    return jsonb_build_object('ok', false, 'error', 'discord_taken');
  end if;
  insert into public.discord_links (discord_user_id, discord_username, bimyah_user_id)
  values (v_code.discord_user_id, v_code.discord_username, v_uid);
  update public.discord_link_codes
    set redeemed_by = v_uid, redeemed_at = now()
    where code = v_code.code;
  return jsonb_build_object('ok', true, 'discord_username', v_code.discord_username);
end;
$$;
grant execute on function public.redeem_discord_link(text) to authenticated;
revoke execute on function public.redeem_discord_link(text) from public, anon;

create or replace function public.redeem_yapin_link(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.yapin_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.link_attempt_allowed('yapin') then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.yapin_link_codes
    where code = upper(trim(p_code))
    for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'code_expired');
  end if;
  if exists (select 1 from public.yapin_links where bimyah_user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'already_linked');
  end if;
  if exists (select 1 from public.yapin_links where yapin_user_id = v_code.yapin_user_id) then
    return jsonb_build_object('ok', false, 'error', 'yapin_taken');
  end if;
  insert into public.yapin_links (yapin_user_id, yapin_username, bimyah_user_id)
  values (v_code.yapin_user_id, v_code.yapin_username, v_uid);
  update public.yapin_link_codes
    set redeemed_by = v_uid, redeemed_at = now()
    where code = v_code.code;
  return jsonb_build_object('ok', true, 'yapin_username', v_code.yapin_username);
end;
$$;
grant execute on function public.redeem_yapin_link(text) to authenticated;
revoke execute on function public.redeem_yapin_link(text) from public, anon;

-- ------------------------------------------------------------------
-- Unlink revocation (M26/M27): deleting discord_links alone left
-- app_metadata.discord_id behind, and the exchange route resolved
-- it and re-created the link. Clear every binding store atomically.
create or replace function public.unlink_discord()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  delete from public.discord_links where bimyah_user_id = v_uid;
  update auth.users
     set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'discord_id',
         raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'discord_id'
   where id = v_uid;
  return jsonb_build_object('ok', true);
end;
$$;
grant execute on function public.unlink_discord() to authenticated;
revoke execute on function public.unlink_discord() from public, anon;

-- Bot /unlink path (service role only): same full revocation keyed
-- by Discord id, including accounts whose link row is already gone
-- but whose metadata binding remains.
create or replace function public.unlink_discord_by_id(p_discord_user_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.discord_links where discord_user_id = p_discord_user_id;
  update auth.users
     set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'discord_id',
         raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'discord_id'
   where raw_app_meta_data ->> 'discord_id' = p_discord_user_id
      or raw_user_meta_data ->> 'discord_id' = p_discord_user_id;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.unlink_discord_by_id(text)
  from public, anon, authenticated;
grant execute on function public.unlink_discord_by_id(text) to service_role;

-- ------------------------------------------------------------------
-- Push subscription SSRF + amplification (M12/M13/M20). Direct
-- PostgREST inserts bypass the server schema, so the table itself
-- enforces the push-service allowlist and the per-user cap.
alter table public.push_subscriptions
  drop constraint if exists push_subscriptions_endpoint_allowlist;
alter table public.push_subscriptions
  add constraint push_subscriptions_endpoint_allowlist check (
    length(endpoint) <= 1000
    and length(p256dh) <= 200
    and length(auth) <= 100
    and endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com)(/.*)?$'
  ) not valid;
-- Existing rows verified clean 2026-12-12 (1 row, fcm.googleapis.com).
alter table public.push_subscriptions
  validate constraint push_subscriptions_endpoint_allowlist;

create or replace function public.push_subscriptions_cap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Keep only the newest 10 subscriptions per account.
  delete from public.push_subscriptions
   where user_id = new.user_id
     and id not in (
       select id from public.push_subscriptions
        where user_id = new.user_id
        order by created_at desc, id desc
        limit 10
     );
  return new;
end;
$$;
revoke execute on function public.push_subscriptions_cap()
  from public, anon, authenticated;

drop trigger if exists push_subscriptions_cap_trigger
  on public.push_subscriptions;
create trigger push_subscriptions_cap_trigger
  after insert on public.push_subscriptions
  for each row execute function public.push_subscriptions_cap();

-- ------------------------------------------------------------------
-- Link-in-bio host (M28): direct profiles updates cannot store an
-- off-domain link. Existing rows verified clean 2026-12-12.
alter table public.profiles
  drop constraint if exists profiles_link_in_bio_host;
alter table public.profiles
  add constraint profiles_link_in_bio_host check (
    link_in_bio is null
    or link_in_bio ~ '^https://([a-z0-9-]+\.)?creatorshout\.link([/?#].*)?$'
  ) not valid;
alter table public.profiles
  validate constraint profiles_link_in_bio_host;
