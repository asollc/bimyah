-- Security audit 2026-12-18, batch A-sql-wallet (39 findings).
-- Idempotent: safe to run twice. Parent applies; not applied by author.
--
-- Inspect-first evidence (live, read-only, 2026-12-18):
-- * credit_bimbits, credit_bimbucks, transfer_bimbucks,
--   purchase_bmart_item, purchase_badge_slot, purchase_emblem_slot,
--   purchase_custom_card_slots: SECURITY DEFINER, EXECUTE only
--   postgres+service_role. #1/#2/#9/#10/#38/#39/#60 are legacy
--   re-run hazards (guards appended to those files), re-asserted in
--   section 1. Bodies already check service_role (20261212010000,
--   20261212030000); purchase_bmart_item already resolves price/kind
--   from bmart_products and rejects hidden/purged items.
-- * has_role/has_bimyah_plus: EXECUTE authenticated+service_role,
--   bodies already answer only for self/admin/service (#130/#131
--   closed live); re-asserted in section 1.
-- * friendships live policies: insert pending-only, update
--   addressee-accept only, guard_friendship_update trigger present
--   (#37/#138/#171 closed live). Direct-insert caps missing (#140).
-- * push_subscriptions: endpoint allowlist + keys constraints live,
--   guard_push_subscription BEFORE trigger (advisory lock, prune to
--   9) and after-insert cap trigger live, 1 row (#36 closed live;
--   #175 lock added to the after trigger in section 6).
-- * share_events: method/source check constraints live, 4 rows
--   (#133/#172 field bounds closed; rate bound added section 7).
-- * user_presence policy still allows any friendship row incl.
--   pending requester (#136/#139 live).
-- * bmart_products SELECT policy USING(true), 21 hidden rows (#137).
-- * discord_games/discord_intents: RLS on but policy
--   "Anyone can manage ..." USING(true) WITH CHECK(true), full
--   anon/authenticated grants, 0 rows each (#61 CONFIRMED LIVE).
--   Only caller is src/routes/api/discord/game.ts with
--   SUPABASE_SERVICE_ROLE_KEY, so service_role-only is safe.
-- * payments: authenticated SELECT is column-limited (no raw),
--   anon has no SELECT; but anon/authenticated hold table-level
--   INSERT/UPDATE/DELETE incl. raw (#170 residual).
-- * storage card-backs: owner UPDATE and DELETE policies live (#132).
-- * user_equipped guard trigger live (#169 closed live).
-- * game_rooms/game_match_results: 0 rows; results PK
--   (code, match_number), no instance/expiry (#40-#44/#141/#142).
-- * auth.sessions/auth.refresh_tokens exist with session_id;
--   unlink_discord deletes only link+metadata (#13 live).
-- * yapin/discord link codes live are 8 chars; preview/redeem RPCs
--   accept anonymous sessions via link_attempt_allowed (#63).
-- * add_custom_card_back live body: SELECT INTO _purchased with no
--   FOUND check (#62) and status-only B+ check (#174, also in
--   guard_profile_update).
--
-- Verify after applying (as service_role where noted):
--   SET ROLE service_role; -- then wallet RPCs still execute;
--   RESET ROLE; SET ROLE authenticated; -- wallet RPCs denied,
--   has_role(other,'admin') = false. RESET ROLE;
--   select tablename, policyname, qual from pg_policies
--    where tablename in ('discord_games','discord_intents',
--      'bmart_products','user_presence');
--   select proname, proacl from pg_proc p join pg_namespace n
--     on n.oid = p.pronamespace where n.nspname = 'public'
--     and proname like 'credit_%';
--   Then run security-check.py (safe-migrate step 7).
-- Product/architecture flags are listed at the end of this file;
-- this migration does NOT close host gameplay authority (#44 tail,
-- #64 realtime topic revocation). That needs the server relay /
-- client topic change.

-- ==================================================================
-- 1. Wallet + role helpers: re-assert service_role-only EXECUTE.
-- ==================================================================
revoke execute on function public.credit_bimbits(uuid, integer) from public, anon, authenticated;
revoke execute on function public.credit_bimbucks(uuid, integer) from public, anon, authenticated;
revoke execute on function public.transfer_bimbucks(uuid, uuid, integer, text) from public, anon, authenticated;
revoke execute on function public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) from public, anon, authenticated;
revoke execute on function public.purchase_badge_slot(uuid) from public, anon, authenticated;
revoke execute on function public.purchase_emblem_slot(uuid) from public, anon, authenticated;
revoke execute on function public.purchase_custom_card_slots(uuid, integer) from public, anon, authenticated;
grant execute on function public.credit_bimbits(uuid, integer) to service_role;
grant execute on function public.credit_bimbucks(uuid, integer) to service_role;
grant execute on function public.transfer_bimbucks(uuid, uuid, integer, text) to service_role;
grant execute on function public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) to service_role;
grant execute on function public.purchase_badge_slot(uuid) to service_role;
grant execute on function public.purchase_emblem_slot(uuid) to service_role;
grant execute on function public.purchase_custom_card_slots(uuid, integer) to service_role;

revoke execute on function public.has_role(uuid, public.app_role) from public, anon;
revoke execute on function public.has_bimyah_plus(uuid) from public, anon;
grant execute on function public.has_role(uuid, public.app_role) to authenticated, service_role;
grant execute on function public.has_bimyah_plus(uuid) to authenticated, service_role;

-- ==================================================================
-- 2. #61 discord_games / discord_intents: service_role only.
--    Created outside migrations originally; create-if-missing keeps
--    fresh setups working, with explicit GRANTs (Oct 2026 rule).
-- ==================================================================
create table if not exists public.discord_games (
  code text primary key,
  state jsonb not null,
  updated_at timestamptz default now(),
  host_secret_hash text,
  created_at timestamptz not null default now(),
  seat_tokens jsonb not null default '{}'::jsonb
);
create table if not exists public.discord_intents (
  id bigint generated by default as identity primary key,
  code text not null,
  intent jsonb not null,
  created_at timestamptz default now()
);
alter table public.discord_games enable row level security;
alter table public.discord_intents enable row level security;
drop policy if exists "Anyone can manage discord games" on public.discord_games;
drop policy if exists "Anyone can manage discord intents" on public.discord_intents;
revoke all on public.discord_games from public, anon, authenticated;
revoke all on public.discord_intents from public, anon, authenticated;
grant select, insert, update, delete on public.discord_games to service_role;
grant select, insert, update, delete on public.discord_intents to service_role;
grant usage, select, update on all sequences in schema public to service_role;

-- ==================================================================
-- 3. #13 Discord unlink revokes sessions. unlink_discord keeps the
--    caller's current session (JWT session_id claim) and revokes
--    every other session/refresh token; unlink_discord_by_id
--    revokes all sessions for the resolved account(s). Note: an
--    already-issued access token stays valid until it expires
--    (stateless JWT); refresh is cut off immediately.
-- ==================================================================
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

create or replace function public.unlink_discord_by_id(p_discord_user_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
begin
  select coalesce(array_agg(distinct id), '{}') into v_ids
    from (
      select bimyah_user_id as id from public.discord_links
       where discord_user_id = p_discord_user_id
      union
      select id from auth.users
       where raw_app_meta_data ->> 'discord_id' = p_discord_user_id
          or raw_user_meta_data ->> 'discord_id' = p_discord_user_id
    ) s;
  delete from public.discord_links where discord_user_id = p_discord_user_id;
  update auth.users
     set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'discord_id',
         raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'discord_id'
   where id = any (v_ids);
  delete from auth.refresh_tokens where user_id = any (select unnest(v_ids)::text);
  delete from auth.sessions where user_id = any (v_ids);
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.unlink_discord_by_id(text)
  from public, anon, authenticated;
grant execute on function public.unlink_discord_by_id(text) to service_role;

-- ==================================================================
-- 4. #63 Link codes: anonymous sessions cannot preview/redeem
--    (all four RPCs gate on link_attempt_allowed), plus a global
--    per-platform attempt cap so minting guest sessions does not
--    reset the budget. Per-user cap stays 20/hour.
-- ==================================================================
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
  if exists (select 1 from auth.users
              where id = v_uid and coalesce(is_anonymous, false)) then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtext('link:' || p_platform || ':' || v_uid::text));
  select count(*) into v_count
    from public.link_redeem_attempts
   where platform = p_platform
     and created_at > now() - interval '1 hour';
  if v_count >= 200 then
    return false;
  end if;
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

-- ==================================================================
-- 5. Friendships direct-insert caps (#140), presence (#136/#139),
--    equipped ownership trigger re-assert (#169).
-- ==================================================================
create or replace function public.guard_friendship_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') = 'service_role' then
    return new;
  end if;
  new.id := gen_random_uuid();
  new.created_at := now();
  new.updated_at := now();
  new.status := 'pending';
  if not exists (select 1 from public.profiles where id = new.addressee_id) then
    raise exception 'Player not found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.requester_id::text, 3));
  if (select count(*) from public.friendships
       where requester_id = new.requester_id and status = 'pending') >= 50 then
    raise exception 'Too many pending friend requests';
  end if;
  if not public.check_rate_limit(
       'friend-request-direct:' || new.requester_id::text, 20, 3600) then
    raise exception 'Too many friend requests. Please wait a bit before sending more.';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_friendship_insert()
  from public, anon, authenticated;
drop trigger if exists guard_friendship_insert on public.friendships;
create trigger guard_friendship_insert
  before insert on public.friendships
  for each row execute function public.guard_friendship_insert();

drop policy if exists "Presence viewable by authenticated" on public.user_presence;
drop policy if exists "Presence viewable by friends" on public.user_presence;
create policy "Presence viewable by friends" on public.user_presence
  for select to authenticated
  using (
    auth.uid() = user_id
    or exists (
      select 1 from public.friendships f
      where (f.status = 'accepted'
             and ((f.requester_id = auth.uid() and f.addressee_id = user_presence.user_id)
               or (f.addressee_id = auth.uid() and f.requester_id = user_presence.user_id)))
         or (f.status = 'pending' and f.addressee_id = auth.uid()
             and f.requester_id = user_presence.user_id)
    )
  );

drop trigger if exists guard_user_equipped on public.user_equipped;
create trigger guard_user_equipped
  before insert or update on public.user_equipped
  for each row execute function public.guard_user_equipped();

-- ==================================================================
-- 6. #175 Push cap: serialize the after-insert prune on the same
--    advisory lock the before-insert guard uses.
-- ==================================================================
create or replace function public.push_subscriptions_cap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));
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
drop trigger if exists push_subscriptions_cap_trigger on public.push_subscriptions;
create trigger push_subscriptions_cap_trigger
  after insert on public.push_subscriptions
  for each row execute function public.push_subscriptions_cap();

-- ==================================================================
-- 7. #133/#172/#173 share_events: server timestamps/ids, global
--    and per-user hourly caps on the direct insert path, retention.
--    Server path (recordShareEvent) already IP-limits at 30/hour;
--    these bounds stop direct PostgREST floods. 1000/hour global is
--    far above live volume (4 rows total at inspection).
-- ==================================================================
create or replace function public.guard_share_event_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') = 'service_role' then
    return new;
  end if;
  new.id := gen_random_uuid();
  new.created_at := now();
  perform pg_advisory_xact_lock(hashtext('share-events-global'));
  if (select count(*) from public.share_events
       where created_at > now() - interval '1 hour') >= 1000 then
    raise exception 'Too many share events';
  end if;
  if new.user_id is not null
     and (select count(*) from public.share_events
           where user_id = new.user_id
             and created_at > now() - interval '1 hour') >= 100 then
    raise exception 'Too many share events';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_share_event_insert()
  from public, anon, authenticated;
drop trigger if exists guard_share_event_insert on public.share_events;
create trigger guard_share_event_insert
  before insert on public.share_events
  for each row execute function public.guard_share_event_insert();

create or replace function public.cleanup_share_events()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare v_count int;
begin
  delete from public.share_events where created_at < now() - interval '180 days';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.cleanup_share_events() from public, anon, authenticated;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job
      where jobname = 'bimyah-share-events-retention';
    perform cron.schedule('bimyah-share-events-retention', '41 4 * * *',
      'select public.cleanup_share_events()');
  end if;
end $$;

-- ==================================================================
-- 8. #137 hidden bmart products, #170 payments.raw, #132 storage.
-- ==================================================================
drop policy if exists "Anyone can read bmart products" on public.bmart_products;
create policy "Anyone can read bmart products" on public.bmart_products
  for select to anon, authenticated
  using (
    hidden = false
    or public.has_role(auth.uid(), 'admin')
    or exists (select 1 from public.user_inventory ui
               where ui.user_id = auth.uid() and ui.item_id = bmart_products.id)
  );
revoke insert, update, delete, truncate on public.bmart_products from anon;

revoke all on public.payments from anon;
revoke update, delete, truncate, references, trigger on public.payments from authenticated;
revoke select, insert on public.payments from authenticated;
grant select (id, user_id, subscription_id, amount_cents, currency, plan,
              status, paypal_order_id, paypal_capture_id,
              paypal_subscription_id, created_at, stripe_session_id,
              stripe_payment_intent_id, environment)
  on public.payments to authenticated;
-- Admin gift allocation inserts payments as authenticated admin
-- (src/routes/admin.tsx); keep insert on non-raw columns only.
grant insert (id, user_id, subscription_id, amount_cents, currency, plan,
              status, paypal_order_id, paypal_capture_id,
              paypal_subscription_id, created_at, stripe_session_id,
              stripe_payment_intent_id, environment)
  on public.payments to authenticated;
grant all on public.payments to service_role;

drop policy if exists "Users update own card back" on storage.objects;
drop policy if exists "Users delete own card back" on storage.objects;
create policy "Users delete own card back" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'card-backs'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not exists (
      select 1 from public.card_backs cb
      where cb.user_id = auth.uid() and cb.image_url like '%/' || name
    )
  );

-- ==================================================================
-- 9. #62/#174 card-back slot null + B+ period rule; #134/#135
--    display-name sanitization/confusable skeleton, signup avatar.
-- ==================================================================
create or replace function public.add_custom_card_back(
  _user_id uuid, _image_url text, _activate boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _purchased integer := 0;
  _free integer := 0;
  _filled integer := 0;
  _id uuid;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if _image_url is null or length(_image_url) > 2048
     or _image_url not like 'https://%' then
    raise exception 'Invalid card back image';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(_user_id::text, 1));
  select coalesce(custom_slots_purchased, 0) into _purchased
    from public.wallets where user_id = _user_id;
  _purchased := coalesce(_purchased, 0);
  if public.has_bimyah_plus(_user_id) then
    _free := 1;
  end if;
  select count(*) into _filled from public.card_backs where user_id = _user_id;
  if _filled >= _purchased + _free then
    raise exception 'No empty unlocked slot available. Purchase a slot first.';
  end if;
  if _activate then
    update public.card_backs set is_active = false
     where user_id = _user_id and is_active;
  end if;
  insert into public.card_backs (user_id, image_url, is_active)
  values (_user_id, _image_url, _activate)
  returning id into _id;
  return jsonb_build_object('id', _id);
end;
$$;
revoke execute on function public.add_custom_card_back(uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.add_custom_card_back(uuid, text, boolean)
  to service_role;

create or replace function public.sanitize_display_name(p_name text)
returns text
language sql
immutable
as $$
  select substring(
    btrim(regexp_replace(
      regexp_replace(coalesce(p_name, ''),
        '[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]',
        '', 'g'),
      '\s+', ' ', 'g'))
    from 1 for 14)
$$;

create or replace function public.display_name_skeleton(p_name text)
returns text
language sql
immutable
as $$
  select regexp_replace(
    translate(lower(public.sanitize_display_name(p_name)),
      'аеорсухкмнтвіјѕһαβεηικμνορτυχως013457@$!',
      'aeopcyxkmhtbijshabenikuvoptuxwsoleastasi'),
    '[\s_\-.]', '', 'g')
$$;

revoke execute on function public.sanitize_display_name(text) from public, anon, authenticated;
revoke execute on function public.display_name_skeleton(text) from public, anon, authenticated;
grant execute on function public.sanitize_display_name(text) to service_role;
grant execute on function public.display_name_skeleton(text) to service_role;

create or replace function public.guard_profile_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.display_name := public.sanitize_display_name(new.display_name);
    if new.display_name = '' then
      new.display_name := 'Player';
    end if;
    if coalesce(auth.role(), 'service_role') <> 'service_role'
       and not public.has_role(auth.uid(), 'admin')
       and exists (select 1 from public.profiles p
                    where p.id <> new.id
                      and public.display_name_skeleton(p.display_name)
                          = public.display_name_skeleton(new.display_name)) then
      raise exception 'Display name is taken';
    end if;
    if new.avatar_url is not null
       and coalesce(auth.role(), 'service_role') <> 'service_role'
       and not public.has_role(auth.uid(), 'admin')
       and not public.has_bimyah_plus(new.id) then
      new.avatar_url := null;
    end if;
    return new;
  end if;
  if new.display_name is distinct from old.display_name then
    new.display_name := public.sanitize_display_name(new.display_name);
    if coalesce(auth.role(), 'service_role') <> 'service_role'
       and not public.has_role(auth.uid(), 'admin')
       and exists (select 1 from public.profiles p
                    where p.id <> new.id
                      and public.display_name_skeleton(p.display_name)
                          = public.display_name_skeleton(new.display_name)) then
      raise exception 'Display name is taken';
    end if;
  end if;
  if coalesce(auth.role(), 'service_role') = 'service_role'
     or public.has_role(auth.uid(), 'admin') then
    return new;
  end if;
  if new.avatar_url is distinct from old.avatar_url
     and new.avatar_url is not null
     and not public.has_bimyah_plus(new.id) then
    raise exception 'Bimyah!+ is required to set a custom avatar.';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_profile_update on public.profiles;
create trigger guard_profile_update
  before update on public.profiles
  for each row execute function public.guard_profile_update();
drop trigger if exists guard_profile_insert on public.profiles;
create trigger guard_profile_insert
  before insert on public.profiles
  for each row execute function public.guard_profile_update();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base_name text;
  candidate text;
  suffix int := 0;
begin
  if coalesce(new.is_anonymous, false) then
    return new;
  end if;
  base_name := public.sanitize_display_name(coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
    split_part(coalesce(new.email, ''), '@', 1)
  ));
  if base_name = '' then
    base_name := 'Player';
  end if;
  candidate := base_name;
  while exists (
    select 1 from public.profiles
     where lower(display_name) = lower(candidate)
        or public.display_name_skeleton(display_name)
           = public.display_name_skeleton(candidate)
  ) loop
    suffix := suffix + 1;
    candidate := substring(base_name from 1 for 14 - length(suffix::text))
                 || suffix::text;
    if suffix > 9999 then
      candidate := substring(base_name from 1 for 10) || substr(new.id::text, 1, 4);
      exit;
    end if;
  end loop;
  -- Signup metadata avatar_url is attacker-controlled and bypassed
  -- the B+ custom-avatar gate; provider flows (Discord exchange)
  -- set the avatar server-side after creation instead.
  insert into public.profiles (id, display_name, avatar_url)
  values (new.id, candidate, null)
  on conflict (id) do nothing;
  insert into public.user_roles (user_id, role)
  values (new.id, 'user')
  on conflict (user_id, role) do nothing;
  return new;
end;
$$;

-- ==================================================================
-- 10. Private rooms #40-#44, #141, #142.
--     Interim DB bounds only: host gameplay authority and Realtime
--     topic revocation (#64) still need the server relay / client
--     incarnation topics. See flags at end of file.
-- ==================================================================
alter table public.game_rooms
  add column if not exists instance_id uuid not null default gen_random_uuid();
alter table public.game_match_results
  add column if not exists room_instance_id uuid;
update public.game_match_results
   set room_instance_id = gen_random_uuid()
 where room_instance_id is null;
alter table public.game_match_results
  alter column room_instance_id set default gen_random_uuid();
alter table public.game_match_results
  alter column room_instance_id set not null;
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conrelid = 'public.game_match_results'::regclass
       and conname = 'game_match_results_pkey'
       and pg_get_constraintdef(oid) = 'PRIMARY KEY (code, match_number)'
  ) then
    alter table public.game_match_results
      drop constraint game_match_results_pkey;
    alter table public.game_match_results
      add constraint game_match_results_pkey
      primary key (code, match_number, room_instance_id);
  end if;
end $$;
create index if not exists game_match_results_code_match_idx
  on public.game_match_results (code, match_number, created_at desc);
create index if not exists game_rooms_host_active_idx
  on public.game_rooms (host_uid, expires_at);

-- #41 no silent-host takeover, #42 per-host cap + creation rate +
-- 24h lifetime cap, #40 stale results purged on code reuse.
create or replace function public.create_game_room(
  p_code text, p_host_seat text, p_token_hash text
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
     or (p_token_hash is not null and length(p_token_hash) > 128) then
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
      -- Host silence no longer transfers ownership. A different
      -- session (incl. a rehost with cached state) must wait for
      -- expiry or use a future server-verified rehost token.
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
            host_seat_id = coalesce(p_host_seat, host_seat_id)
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
    insert into public.game_rooms (code, host_uid, host_seat_id)
    values (p_code, auth.uid(), p_host_seat)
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

-- #43 join enumeration bounds, #142 room-row lock serializes caps.
create or replace function public.join_game_room(
  p_code text, p_role text, p_seat_id text, p_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_member public.game_room_members%rowtype;
  v_count int;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or p_role not in ('pending','spectator')
     or (p_token_hash is not null and length(p_token_hash) > 128) then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  select * into v_room from public.game_rooms
   where code = p_code and expires_at > now() for update;
  if not found then
    if not public.check_rate_limit(
         'room-join-miss:' || auth.uid()::text, 30, 3600) then
      return jsonb_build_object('ok', false, 'reason', 'rate_limited');
    end if;
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_member from public.game_room_members
    where code = p_code and auth_uid = auth.uid() for update;
  if found then
    update public.game_room_members
      set token_hash = p_token_hash, updated_at = now()
      where code = p_code and auth_uid = auth.uid();
    return jsonb_build_object('ok', true, 'role', v_member.role,
                              'seat_id', v_member.seat_id,
                              'instance_id', v_room.instance_id);
  end if;
  if not public.check_rate_limit(
       'room-join:' || auth.uid()::text, 20, 3600) then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  if p_role = 'spectator' then
    select count(*) into v_count from public.game_room_members
      where code = p_code and role = 'spectator';
    if v_count >= 20 then
      return jsonb_build_object('ok', false, 'reason', 'spectators_full');
    end if;
    if p_seat_id is null or p_seat_id !~ '^[A-Za-z0-9_-]{1,64}$'
       or exists (select 1 from public.game_room_members
                  where code = p_code and seat_id = p_seat_id) then
      return jsonb_build_object('ok', false, 'reason', 'seat_taken');
    end if;
    insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
    values (p_code, auth.uid(), p_seat_id, 'spectator', p_token_hash);
    return jsonb_build_object('ok', true, 'role', 'spectator',
                              'seat_id', p_seat_id,
                              'instance_id', v_room.instance_id);
  end if;
  select count(*) into v_count from public.game_room_members
    where code = p_code and role = 'pending';
  if v_count >= 40 then
    return jsonb_build_object('ok', false, 'reason', 'full');
  end if;
  insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
  values (p_code, auth.uid(), null, 'pending', p_token_hash);
  return jsonb_build_object('ok', true, 'role', 'pending', 'seat_id', null,
                            'instance_id', v_room.instance_id);
end;
$$;

-- #44 (partial): a seat can only be bound to the member's own
-- account id (signed-in auth_uid) or null (guest), never a victim.
create or replace function public.bind_game_seat(
  p_code text, p_token_hash text, p_seat_id text, p_account_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid;
begin
  if p_seat_id is null or p_seat_id !~ '^[A-Za-z0-9_-]{1,64}$'
     or p_token_hash is null or length(p_token_hash) > 128 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if not exists (select 1 from public.game_rooms
                 where code = p_code and host_uid = auth.uid()
                   and expires_at > now()) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  select auth_uid into v_uid from public.game_room_members
    where code = p_code and token_hash = p_token_hash;
  if v_uid is null then
    return jsonb_build_object('ok', false, 'reason', 'unknown_member');
  end if;
  if p_account_id is not null and p_account_id <> v_uid then
    return jsonb_build_object('ok', false, 'reason', 'account_mismatch');
  end if;
  update public.game_room_members
    set seat_id = null, role = 'pending', account_id = null, updated_at = now()
    where code = p_code and seat_id = p_seat_id and auth_uid <> v_uid;
  update public.game_room_members
    set seat_id = p_seat_id, role = 'player', account_id = p_account_id,
        updated_at = now()
    where code = p_code and auth_uid = v_uid;
  return jsonb_build_object('ok', true, 'seat_id', p_seat_id);
end;
$$;

create or replace function public.touch_game_room(p_code text)
returns boolean
language sql
security definer
set search_path = public
as $$
  update public.game_rooms
    set updated_at = now(),
        expires_at = least(now() + interval '6 hours',
                           created_at + interval '24 hours')
    where code = p_code and host_uid = auth.uid() and expires_at > now()
  returning true;
$$;

-- #44 (partial) + #141: bounded payload, winner/champion among
-- seats, every non-bot seat must be a real bound member seat (or
-- the host seat), account ids must match the bound member, seats
-- rebuilt server-side from validated fields only. A host with real
-- alt members can still forge outcomes; that tail needs the relay.
create or replace function public.record_match_result(
  p_code text, p_match_number int, p_winner_seat text,
  p_champion_seat text, p_mode text, p_point_limit int,
  p_duration_ms int, p_seats jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_seat jsonb;
  v_seats jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
  v_seat_id text;
  v_account text;
begin
  select * into v_room from public.game_rooms
   where code = p_code and host_uid = auth.uid() and expires_at > now();
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  if p_match_number < 1 or p_match_number > 10000
     or jsonb_typeof(p_seats) <> 'array'
     or jsonb_array_length(p_seats) < 1
     or jsonb_array_length(p_seats) > 8
     or octet_length(p_seats::text) > 8192
     or (p_winner_seat is not null and p_winner_seat !~ '^[A-Za-z0-9_-]{1,64}$')
     or (p_champion_seat is not null and p_champion_seat !~ '^[A-Za-z0-9_-]{1,64}$')
     or coalesce(p_mode, 'standard') !~ '^[A-Za-z0-9_-]{1,32}$'
     or (p_point_limit is not null and (p_point_limit < 0 or p_point_limit > 100000))
     or (p_duration_ms is not null and (p_duration_ms < 0 or p_duration_ms > 86400000)) then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if not public.check_rate_limit(
       'room-record:' || auth.uid()::text, 40, 3600) then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  for v_seat in select * from jsonb_array_elements(p_seats) loop
    if jsonb_typeof(v_seat) <> 'object'
       or octet_length(v_seat::text) > 1024 then
      return jsonb_build_object('ok', false, 'reason', 'invalid');
    end if;
    v_seat_id := v_seat ->> 'seat_id';
    v_account := v_seat ->> 'account_id';
    if v_seat_id is null or v_seat_id !~ '^[A-Za-z0-9_-]{1,64}$'
       or v_seat_id = any (v_seen)
       or (v_account is not null
           and v_account !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
       or (v_seat ? 'is_bot' and jsonb_typeof(v_seat -> 'is_bot') <> 'boolean')
       or (v_seat ? 'guest' and jsonb_typeof(v_seat -> 'guest') <> 'boolean')
       or (v_seat ? 'is_host' and jsonb_typeof(v_seat -> 'is_host') <> 'boolean')
       or (v_seat ? 'sets_locked'
           and (jsonb_typeof(v_seat -> 'sets_locked') <> 'number'
                or (v_seat ->> 'sets_locked')::numeric < 0
                or (v_seat ->> 'sets_locked')::numeric > 100)) then
      return jsonb_build_object('ok', false, 'reason', 'invalid');
    end if;
    v_seen := v_seen || v_seat_id;
    if coalesce((v_seat ->> 'is_bot')::boolean, false) then
      if v_account is not null then
        return jsonb_build_object('ok', false, 'reason', 'invalid');
      end if;
    elsif v_seat_id = v_room.host_seat_id then
      if v_account is not null and v_account::uuid <> v_room.host_uid then
        return jsonb_build_object('ok', false, 'reason', 'invalid');
      end if;
    elsif not exists (
      select 1 from public.game_room_members m
       where m.code = p_code and m.seat_id = v_seat_id
         and m.role in ('player', 'host')
         and (v_account is null or m.account_id = v_account::uuid)
    ) then
      return jsonb_build_object('ok', false, 'reason', 'invalid');
    end if;
    v_seats := v_seats || jsonb_build_object(
      'seat_id', v_seat_id,
      'account_id', v_account,
      'is_bot', coalesce((v_seat ->> 'is_bot')::boolean, false),
      'guest', coalesce((v_seat ->> 'guest')::boolean, false),
      'sets_locked', coalesce((v_seat ->> 'sets_locked')::int, 0),
      'is_host', v_seat_id = v_room.host_seat_id);
  end loop;
  if (p_winner_seat is not null and not (p_winner_seat = any (v_seen)))
     or (p_champion_seat is not null and not (p_champion_seat = any (v_seen))) then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  insert into public.game_match_results
    (code, match_number, winner_seat, champion_seat, mode, point_limit,
     duration_ms, seats, recorded_by, room_instance_id)
  values
    (p_code, p_match_number, p_winner_seat, p_champion_seat,
     coalesce(nullif(p_mode, ''), 'standard'), p_point_limit,
     p_duration_ms, v_seats, auth.uid(), v_room.instance_id)
  on conflict (code, match_number, room_instance_id) do nothing;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.cleanup_expired_game_rooms()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare v_count int;
begin
  delete from public.game_rooms where expires_at <= now();
  get diagnostics v_count = row_count;
  delete from public.game_match_results
   where created_at < now() - interval '7 days';
  return v_count;
end;
$$;
revoke all on function public.cleanup_expired_game_rooms()
  from public, anon, authenticated;

create or replace function public.my_room_membership(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  v_role text;
  v_seat text;
  v_instance uuid;
begin
  select m.role, m.seat_id, r.instance_id into v_role, v_seat, v_instance
    from public.game_room_members m
    join public.game_rooms r on r.code = m.code
   where m.code = p_code and m.auth_uid = auth.uid();
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_member');
  end if;
  return jsonb_build_object('ok', true, 'role', v_role,
                            'seat_id', v_seat,
                            'instance_id', v_instance);
end;
$$;

revoke all on function public.create_game_room(text,text,text) from public, anon;
revoke all on function public.join_game_room(text,text,text,text) from public, anon;
revoke all on function public.bind_game_seat(text,text,text,uuid) from public, anon;
revoke all on function public.touch_game_room(text) from public, anon;
revoke all on function public.record_match_result(text,int,text,text,text,int,int,jsonb) from public, anon;
revoke all on function public.my_room_membership(text) from public, anon;
grant execute on function public.create_game_room(text,text,text) to authenticated;
grant execute on function public.join_game_room(text,text,text,text) to authenticated;
grant execute on function public.bind_game_seat(text,text,text,uuid) to authenticated;
grant execute on function public.touch_game_room(text) to authenticated;
grant execute on function public.record_match_result(text,int,text,text,text,int,int,jsonb) to authenticated;
grant execute on function public.my_room_membership(text) to authenticated;

-- ==================================================================
-- Flags for Ronya / follow-up builds (not closed by this file):
-- * #44 tail + #64: host gameplay authority and Realtime topic
--   revocation need the server-authoritative relay (Option B) or
--   client incarnation topics. instance_id is now returned by
--   create/join/my_room_membership so the client can adopt
--   game:<code>:<instance_id>:... topics; until it does, a former
--   seat owner with a live subscription may still receive payloads
--   on the deterministic topic. Removing silent-host takeover
--   closes the former-host vector.
-- * #41 tradeoff: rehost from a new session no longer takes over
--   a silent room; same-session host reconnect still works. A
--   server-verified rehost token is the product fix if needed.
-- * #42/#43 residual: per-account caps do not stop Sybil anonymous
--   accounts; global caps / longer codes are a product call.
-- * #13 residual: issued access tokens live until expiry.
-- * #63 residual: Yapin code entropy is external (live codes are
--   8 chars); global cap here is 200 attempts/hour/platform.
-- * #134 residual: skeleton map covers common Cyrillic/Greek/leet
--   confusables, not full Unicode confusable data.
-- ==================================================================
