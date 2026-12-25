-- Bimyah security audit 2026-12-25, discord group.
-- Findings: 13/51 (link/unlink reauthentication), 35 (revocation
-- tombstone), 120 (indexed metadata binding lookup), 166 (unique
-- active Discord entitlement), 175 (durable interaction dedupe).
-- Discord Premium Apps stays OFF (Ronya 2026-12-24): nothing here
-- configures a bot token or SKU map, and entitlement reconciliation
-- remains a safe no-op until he says otherwise.

-- ==================================================================
-- 13/51. Discord link and unlink require a fresh session.
-- A borrowed, hijacked or stale-restored session must not be able
-- to remove the owner's Discord identity and attach its own, which
-- would convert temporary session access into durable Discord
-- sign-in. Fresh means the caller's auth session was created within
-- 30 minutes; token refresh does not create a new session, so an
-- old session cannot refresh its way into freshness. The profile
-- component should prompt for password reauthentication (which
-- starts a fresh session) and map the 'reauth_required' error.
-- ==================================================================
create or replace function public.discord_link_reauth_ok()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_session uuid;
  v_created timestamptz;
begin
  if v_uid is null then
    return false;
  end if;
  begin
    v_session := nullif(
      coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
        ->> 'session_id', '')::uuid;
  exception when others then
    v_session := null;
  end;
  if v_session is null then
    return false;
  end if;
  select created_at into v_created
    from auth.sessions
   where id = v_session and user_id = v_uid;
  if v_created is null then
    return false;
  end if;
  return v_created > now() - interval '30 minutes';
end;
$$;
revoke execute on function public.discord_link_reauth_ok()
  from public, anon, authenticated;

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
  if not public.discord_link_reauth_ok() then
    return jsonb_build_object('ok', false, 'error', 'reauth_required');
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

create or replace function public.unlink_discord()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_session uuid;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.discord_link_reauth_ok() then
    return jsonb_build_object('ok', false, 'error', 'reauth_required');
  end if;
  begin
    v_session := nullif(
      coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
        ->> 'session_id', '')::uuid;
  exception when others then
    v_session := null;
  end;
  delete from public.discord_links where bimyah_user_id = v_uid;
  update auth.users
     set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'discord_id',
         raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'discord_id'
   where id = v_uid;
  delete from auth.refresh_tokens
   where user_id = v_uid::text
     and (v_session is null or session_id is distinct from v_session);
  delete from auth.sessions
   where user_id = v_uid
     and (v_session is null or id is distinct from v_session);
  return jsonb_build_object('ok', true);
end;
$$;
grant execute on function public.unlink_discord() to authenticated;
revoke execute on function public.unlink_discord() from public, anon;

-- ==================================================================
-- 120. Indexed app_metadata.discord_id lookup for Discord sign-in,
-- replacing the full user-list scan (which also gave up after
-- 10000 users and split legacy linked players onto empty accounts).
-- Service role only; returns at most one binding.
-- ==================================================================
-- The Management API role is not the owner of auth.users, so this
-- index creation can fail with 42501 there (verified in the
-- 2026-12-25 deploy dry run). The lookup function below is correct
-- without it; the index is performance only. Skip, do not abort.
do $$
begin
  create index if not exists auth_users_discord_id_idx
    on auth.users ((raw_app_meta_data ->> 'discord_id'))
    where raw_app_meta_data ? 'discord_id';
exception when insufficient_privilege then
  raise notice 'auth_users_discord_id_idx skipped: %', sqlerrm;
end $$;

create or replace function public.lookup_discord_metadata_binding(p_discord_id text)
returns table (id uuid, email text)
language sql
security definer
set search_path = public
as $$
  select u.id, u.email
    from auth.users u
   where u.raw_app_meta_data ->> 'discord_id' = p_discord_id
   limit 1;
$$;
revoke execute on function public.lookup_discord_metadata_binding(text)
  from public, anon, authenticated;
grant execute on function public.lookup_discord_metadata_binding(text)
  to service_role;

-- ==================================================================
-- 35. Admin-revocation tombstone keyed to the Discord entitlement,
-- surviving unlink, relink to an alt, and account deletion. A
-- trigger records every discord-source subscription that gains a
-- revoked_at stamp; reconciliation refuses to re-grant that
-- entitlement id unless it started after the revocation.
-- ==================================================================
create table if not exists public.discord_entitlement_revocations (
  entitlement_ref text primary key,
  discord_user_id text,
  revoked_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.discord_entitlement_revocations enable row level security;
revoke all on public.discord_entitlement_revocations from public, anon, authenticated;
grant select, insert, update, delete
  on public.discord_entitlement_revocations to service_role;

insert into public.discord_entitlement_revocations
  (entitlement_ref, discord_user_id, revoked_at)
select price_id, discord_user_id, revoked_at
  from public.subscriptions
 where source = 'discord'
   and price_id like 'discord_ent:%'
   and revoked_at is not null
on conflict (entitlement_ref) do update
  set revoked_at = least(
        public.discord_entitlement_revocations.revoked_at,
        excluded.revoked_at);

create or replace function public.record_discord_entitlement_revocation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.source = 'discord'
     and new.price_id like 'discord_ent:%'
     and new.revoked_at is not null then
    insert into public.discord_entitlement_revocations
      (entitlement_ref, discord_user_id, revoked_at)
    values (new.price_id, new.discord_user_id, new.revoked_at)
    on conflict (entitlement_ref) do update
      set revoked_at = least(
            public.discord_entitlement_revocations.revoked_at,
            excluded.revoked_at);
  end if;
  return new;
end;
$$;
revoke execute on function public.record_discord_entitlement_revocation()
  from public, anon, authenticated;
drop trigger if exists subscriptions_discord_revocation_tombstone
  on public.subscriptions;
create trigger subscriptions_discord_revocation_tombstone
  after insert or update of revoked_at, source, price_id
  on public.subscriptions
  for each row
  execute function public.record_discord_entitlement_revocation();

-- ==================================================================
-- 166. One Discord entitlement, one active grant, enforced by a
-- unique partial index instead of check-then-insert. Any existing
-- duplicate active rows for one entitlement are cancelled first,
-- keeping the earliest, so the index can build.
-- ==================================================================
update public.subscriptions s
   set status = 'cancelled',
       cancelled_at = coalesce(s.cancelled_at, now())
 where s.source = 'discord'
   and s.status = 'active'
   and s.price_id like 'discord_ent:%'
   and exists (
     select 1
       from public.subscriptions earlier
      where earlier.source = 'discord'
        and earlier.status = 'active'
        and earlier.price_id = s.price_id
        and (earlier.created_at, earlier.id) < (s.created_at, s.id));

create unique index if not exists subscriptions_discord_entitlement_active_uidx
  on public.subscriptions (price_id)
  where source = 'discord'
    and status = 'active'
    and price_id like 'discord_ent:%';

-- ==================================================================
-- 175. Durable Discord interaction replay dedupe. The claim RPC
-- inserts the interaction id under its primary key before
-- dispatch; a replay on any isolate conflicts and is refused.
-- Rows older than a day are pruned opportunistically (the signed
-- timestamp window is 300 seconds).
-- ==================================================================
create table if not exists public.discord_interaction_dedupe (
  interaction_id text primary key,
  created_at timestamptz not null default now()
);
alter table public.discord_interaction_dedupe enable row level security;
revoke all on public.discord_interaction_dedupe from public, anon, authenticated;
grant select, insert, update, delete
  on public.discord_interaction_dedupe to service_role;

create or replace function public.claim_discord_interaction(p_interaction_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted boolean;
begin
  if p_interaction_id is null or p_interaction_id !~ '^[0-9]{5,25}$' then
    return false;
  end if;
  insert into public.discord_interaction_dedupe (interaction_id)
  values (p_interaction_id)
  on conflict (interaction_id) do nothing
  returning true into v_inserted;
  if random() < 0.01 then
    delete from public.discord_interaction_dedupe
     where created_at < now() - interval '1 day';
  end if;
  return coalesce(v_inserted, false);
end;
$$;
revoke execute on function public.claim_discord_interaction(text)
  from public, anon, authenticated;
grant execute on function public.claim_discord_interaction(text)
  to service_role;
