-- Security audit 2026-12-25, rpc/wallet/payments partition.
-- Apply BEFORE deploying the matching code: several RPC handlers and
-- the payments webhook call the functions and columns added here.
-- No data is granted or charged by this migration itself.

-- ------------------------------------------------------------------
-- 41: a checkout claim in flight is not a completed payment. The new
-- enum value is not used inside this migration (Postgres forbids
-- using a just-added enum value in the same transaction); code that
-- writes it runs after this commits.
-- ------------------------------------------------------------------
alter type public.payment_status add value if not exists 'processing';

-- 43/181: last applied Stripe subscription event, and who revoked.
alter table public.subscriptions
  add column if not exists last_stripe_event_created bigint,
  add column if not exists revoked_by text;

-- ------------------------------------------------------------------
-- 160/162: avatar provenance moves out of user-writable
-- user_metadata into a service-role-only profiles column.
-- ------------------------------------------------------------------
alter table public.profiles
  add column if not exists avatar_source text
  check (avatar_source is null or avatar_source in ('bplus', 'admin'));

update public.profiles p
   set avatar_source = u.raw_user_meta_data ->> 'avatar_source'
  from auth.users u
 where u.id = p.id
   and p.avatar_source is null
   and (u.raw_user_meta_data ->> 'avatar_source') in ('bplus', 'admin');

-- guard_profile_update: 20261218000000 body plus avatar_source
-- immutability for non-service, non-admin writers.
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
       and not public.has_role(auth.uid(), 'admin') then
      new.avatar_source := null;
      if exists (select 1 from public.profiles p
                  where p.id <> new.id
                    and public.display_name_skeleton(p.display_name)
                        = public.display_name_skeleton(new.display_name)) then
        raise exception 'Display name is taken';
      end if;
    end if;
    if new.avatar_url is not null
       and coalesce(auth.role(), 'service_role') <> 'service_role'
       and not public.has_role(auth.uid(), 'admin')
       and not public.has_bimyah_plus(new.id) then
      new.avatar_url := null;
      new.avatar_source := null;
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
  if new.avatar_source is distinct from old.avatar_source then
    raise exception 'Avatar source is server managed.';
  end if;
  if new.avatar_url is distinct from old.avatar_url
     and new.avatar_url is not null
     and not public.has_bimyah_plus(new.id) then
    raise exception 'Bimyah!+ is required to set a custom avatar.';
  end if;
  return new;
end;
$$;

-- ------------------------------------------------------------------
-- 98: match dedupe binds to the room instance, so a reused 4-digit
-- code in a later room is a new match. Solo reports keep a null
-- instance and dedupe on the zero uuid in the expression index.
-- ------------------------------------------------------------------
alter table public.challenge_match_reports
  add column if not exists room_instance_id uuid;
alter table public.match_stats
  add column if not exists room_instance_id uuid;

alter table public.challenge_match_reports
  drop constraint if exists challenge_match_reports_pkey;
create unique index if not exists challenge_match_reports_dedupe_uidx
  on public.challenge_match_reports
     (user_id, game_code, match_number,
      coalesce(room_instance_id, '00000000-0000-0000-0000-000000000000'::uuid));

alter table public.match_stats
  drop constraint if exists match_stats_user_id_game_code_match_number_key;
create unique index if not exists match_stats_dedupe_uidx
  on public.match_stats
     (user_id, game_code, match_number,
      coalesce(room_instance_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- ------------------------------------------------------------------
-- 103: decline / unfriend tombstones.
-- ------------------------------------------------------------------
create table if not exists public.friend_declines (
  blocker_id uuid not null,
  blocked_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id)
);
alter table public.friend_declines enable row level security;
grant all on public.friend_declines to service_role;

create or replace function public.guard_friendship_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.friend_declines
              where blocker_id = new.addressee_id
                and blocked_id = new.requester_id) then
    raise exception 'That player is not accepting friend requests.';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_friendship_insert on public.friendships;
create trigger guard_friendship_insert
  before insert on public.friendships
  for each row execute function public.guard_friendship_insert();
revoke execute on function public.guard_friendship_insert()
  from public, anon, authenticated;

-- ------------------------------------------------------------------
-- 32: canonical push endpoints for new writes (NOT VALID so legacy
-- variant rows do not block the migration; they age out on re-sync).
-- ------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'push_subscriptions_endpoint_canonical_check') then
    alter table public.push_subscriptions
      add constraint push_subscriptions_endpoint_canonical_check
      check (endpoint !~ '://[^/]*[A-Z]' and endpoint !~ ':443(/|$)')
      not valid;
  end if;
end $$;

-- ------------------------------------------------------------------
-- 45: idempotent wallet credits. One row per logical credit; a
-- replay with the same key is a no-op in the same transaction.
-- ------------------------------------------------------------------
create table if not exists public.wallet_credit_idempotency (
  idempotency_key text primary key,
  user_id uuid not null,
  currency text not null check (currency in ('bimbucks', 'bimbits')),
  amount integer not null,
  created_at timestamptz not null default now()
);
alter table public.wallet_credit_idempotency enable row level security;
grant all on public.wallet_credit_idempotency to service_role;

create or replace function public.credit_bimbucks_idempotent(
  _key text, _user_id uuid, _amount integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if _key is null or length(_key) = 0 or length(_key) > 300 then
    raise exception 'Invalid idempotency key';
  end if;
  insert into public.wallet_credit_idempotency
    (idempotency_key, user_id, currency, amount)
  values (_key, _user_id, 'bimbucks', _amount)
  on conflict (idempotency_key) do nothing;
  if not found then
    return false;
  end if;
  insert into public.wallets (user_id, bimbucks)
  values (_user_id, _amount)
  on conflict (user_id) do update
    set bimbucks = public.wallets.bimbucks + _amount,
        updated_at = now();
  return true;
end;
$$;
revoke execute on function public.credit_bimbucks_idempotent(text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.credit_bimbucks_idempotent(text, uuid, integer)
  to service_role;

-- ------------------------------------------------------------------
-- 96/129: lifetime slot claim counts the live holder population
-- (gifts and grants included, admin comps excluded) under the
-- bplus_config row lock, not only the drifted counter.
-- ------------------------------------------------------------------
create or replace function public.claim_lifetime_slot()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  _quota integer;
  _sold integer;
  _live integer;
  _effective integer;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  select lifetime_quota, lifetime_sold into _quota, _sold
    from public.bplus_config where id = 1 for update;
  if not found then
    return false;
  end if;
  select count(*) into _live
    from public.subscriptions s
   where s.plan = 'lifetime' and s.status = 'active'
     and not exists (select 1 from public.user_roles r
                      where r.user_id = s.user_id and r.role = 'admin');
  _effective := greatest(coalesce(_sold, 0), _live);
  if _effective >= _quota then
    update public.bplus_config
       set lifetime_sold = _effective, updated_at = now()
     where id = 1;
    return false;
  end if;
  update public.bplus_config
     set lifetime_sold = _effective + 1, updated_at = now()
   where id = 1;
  return true;
end;
$$;

create or replace function public.release_lifetime_slot()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  _sold integer;
  _live integer;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  select lifetime_sold into _sold
    from public.bplus_config where id = 1 for update;
  if not found then
    return;
  end if;
  select count(*) into _live
    from public.subscriptions s
   where s.plan = 'lifetime' and s.status = 'active'
     and not exists (select 1 from public.user_roles r
                      where r.user_id = s.user_id and r.role = 'admin');
  update public.bplus_config
     set lifetime_sold = greatest(_live, coalesce(_sold, 0) - 1),
         updated_at = now()
   where id = 1;
end;
$$;
revoke execute on function public.claim_lifetime_slot() from public, anon, authenticated;
revoke execute on function public.release_lifetime_slot() from public, anon, authenticated;
grant execute on function public.claim_lifetime_slot() to service_role;
grant execute on function public.release_lifetime_slot() to service_role;

-- ------------------------------------------------------------------
-- 99: recruiter activation, sponsor credit, and progress in one
-- transaction. Returns true only for the call that activated.
-- ------------------------------------------------------------------
create or replace function public.activate_recruit(
  _referrer_id uuid, _referred_id uuid, _game_code text, _match_number integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  insert into public.recruit_activations
    (referrer_id, referred_id, game_code, match_number)
  values (_referrer_id, _referred_id, _game_code, _match_number)
  on conflict (referred_id) do nothing;
  if not found then
    return false;
  end if;
  insert into public.wallets (user_id, bimbits)
  values (_referrer_id, 300)
  on conflict (user_id) do update
    set bimbits = public.wallets.bimbits + 300, updated_at = now();
  insert into public.user_challenges
    (user_id, challenge_id, progress, completed_at, awarded)
  values (_referrer_id, 'recruiter', 1, null, false)
  on conflict (user_id, challenge_id) do update
    set progress = public.user_challenges.progress + 1,
        updated_at = now();
  return true;
end;
$$;
revoke execute on function public.activate_recruit(uuid, uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public.activate_recruit(uuid, uuid, text, integer)
  to service_role;

-- ------------------------------------------------------------------
-- 114/163: share claim insert and its 50 Bimbit credit in one
-- transaction, refusing when the account no longer exists.
-- Returns 'inserted', 'duplicate', or 'no_account'.
-- ------------------------------------------------------------------
create or replace function public.insert_share_claim(
  _user_id uuid, _claim_date date, _post_url text,
  _post_platform text, _status text)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if _status not in ('verified', 'pending_review') then
    raise exception 'Invalid share claim status';
  end if;
  if not exists (select 1 from public.profiles where id = _user_id) then
    return 'no_account';
  end if;
  begin
    insert into public.screenshot_share_claims
      (user_id, claim_date, post_url, post_platform,
       verification_status, verified_at)
    values (_user_id, _claim_date, _post_url, _post_platform, _status,
            case when _status = 'verified' then now() else null end);
  exception when unique_violation then
    return 'duplicate';
  end;
  if _status = 'verified' then
    insert into public.wallets (user_id, bimbits)
    values (_user_id, 50)
    on conflict (user_id) do update
      set bimbits = public.wallets.bimbits + 50, updated_at = now();
  end if;
  return 'inserted';
end;
$$;
revoke execute on function public.insert_share_claim(uuid, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.insert_share_claim(uuid, date, text, text, text)
  to service_role;

-- ------------------------------------------------------------------
-- 104: targeted email lookup instead of listing 1000 auth users.
-- ------------------------------------------------------------------
create or replace function public.lookup_user_by_email(_email text)
returns table (id uuid, email_confirmed boolean)
language sql
security definer
set search_path = public
as $$
  select u.id, u.email_confirmed_at is not null
    from auth.users u
   where lower(u.email) = lower(_email)
   limit 1;
$$;
revoke execute on function public.lookup_user_by_email(text)
  from public, anon, authenticated;
grant execute on function public.lookup_user_by_email(text) to service_role;

-- ------------------------------------------------------------------
-- 41/42/60/180: grant a lifetime subscription and finalize its
-- checkout claim in one transaction, under the payment row lock.
-- A refund that flipped the claim first wins: outcome 'refunded'
-- and nothing is granted. The subscription id lands on the claim
-- in the same commit, so a resume can tell its own grant from a
-- concurrent duplicate purchase's grant exactly.
-- ------------------------------------------------------------------
create or replace function public.grant_lifetime_claim(
  _payment_id uuid, _user_id uuid, _source text, _environment text,
  _price_id text, _stripe_customer_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _pay record;
  _sub_id uuid;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  select id, status, subscription_id, raw into _pay
    from public.payments where id = _payment_id for update;
  if not found then
    return jsonb_build_object('outcome', 'missing');
  end if;
  if _pay.status = 'refunded' then
    return jsonb_build_object('outcome', 'refunded');
  end if;
  if _pay.subscription_id is not null then
    return jsonb_build_object('outcome', 'granted',
                              'subscription_id', _pay.subscription_id);
  end if;
  begin
    insert into public.subscriptions
      (user_id, plan, status, source, environment, price_id,
       stripe_customer_id)
    values (_user_id, 'lifetime', 'active', _source, _environment,
            _price_id, _stripe_customer_id)
    returning id into _sub_id;
  exception
    when unique_violation then
      return jsonb_build_object('outcome', 'already_plus');
    when foreign_key_violation then
      return jsonb_build_object('outcome', 'permanent');
  end;
  insert into public.founding_members (user_id) values (_user_id)
  on conflict (user_id) do nothing;
  update public.payments
     set status = 'completed',
         subscription_id = _sub_id,
         raw = coalesce(_pay.raw, '{}'::jsonb)
               || jsonb_build_object('state', 'granted', 'granted', true,
                                     'gift_sub_id', _sub_id)
   where id = _payment_id;
  return jsonb_build_object('outcome', 'granted',
                            'subscription_id', _sub_id);
end;
$$;
revoke execute on function public.grant_lifetime_claim(uuid, uuid, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.grant_lifetime_claim(uuid, uuid, text, text, text, text)
  to service_role;

-- 41: random gift rows and claim finalization in one transaction.
create or replace function public.grant_random_gifts_claim(
  _payment_id uuid, _purchaser_id uuid, _quantity integer,
  _unit_amount_cents integer, _currency text, _environment text,
  _stripe_session_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _pay record;
  _i integer;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if _quantity is null or _quantity < 1 or _quantity > 50 then
    raise exception 'Invalid gift quantity';
  end if;
  select id, status, raw into _pay
    from public.payments where id = _payment_id for update;
  if not found then
    return jsonb_build_object('outcome', 'missing');
  end if;
  if _pay.status = 'refunded' then
    return jsonb_build_object('outcome', 'refunded');
  end if;
  if exists (select 1 from public.bplus_gifts
              where stripe_session_id = _stripe_session_id) then
    update public.payments
       set status = 'completed',
           raw = coalesce(_pay.raw, '{}'::jsonb)
                 || jsonb_build_object('state', 'granted', 'granted', true)
     where id = _payment_id;
    return jsonb_build_object('outcome', 'granted');
  end if;
  for _i in 1.._quantity loop
    insert into public.bplus_gifts
      (purchaser_id, gift_type, status, stripe_session_id,
       amount_cents, currency, environment)
    values (_purchaser_id, 'random', 'pending', _stripe_session_id,
            _unit_amount_cents, _currency, _environment);
  end loop;
  update public.payments
     set status = 'completed',
         raw = coalesce(_pay.raw, '{}'::jsonb)
               || jsonb_build_object('state', 'granted', 'granted', true)
   where id = _payment_id;
  return jsonb_build_object('outcome', 'granted');
exception
  when foreign_key_violation then
    return jsonb_build_object('outcome', 'permanent');
end;
$$;
revoke execute on function public.grant_random_gifts_claim(uuid, uuid, integer, integer, text, text, text)
  from public, anon, authenticated;
grant execute on function public.grant_random_gifts_claim(uuid, uuid, integer, integer, text, text, text)
  to service_role;

-- 41/45: bimbucks credit and claim finalization in one transaction,
-- with the credit itself idempotent on the checkout session key.
create or replace function public.grant_bimbucks_claim(
  _payment_id uuid, _user_id uuid, _amount integer, _key text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _pay record;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  select id, status, raw into _pay
    from public.payments where id = _payment_id for update;
  if not found then
    return jsonb_build_object('outcome', 'missing');
  end if;
  if _pay.status = 'refunded' then
    return jsonb_build_object('outcome', 'refunded');
  end if;
  if coalesce(_pay.raw ->> 'state', '') = 'granted' then
    return jsonb_build_object('outcome', 'granted');
  end if;
  perform public.credit_bimbucks_idempotent(_key, _user_id, _amount);
  update public.payments
     set status = 'completed',
         raw = coalesce(_pay.raw, '{}'::jsonb)
               || jsonb_build_object('state', 'granted', 'granted', true)
   where id = _payment_id;
  return jsonb_build_object('outcome', 'granted');
end;
$$;
revoke execute on function public.grant_bimbucks_claim(uuid, uuid, integer, text)
  from public, anon, authenticated;
grant execute on function public.grant_bimbucks_claim(uuid, uuid, integer, text)
  to service_role;

-- ------------------------------------------------------------------
-- 116: transfer idempotency. Body is the 20261212010000 definition
-- plus the optional key; the old 4-arg function is dropped so the
-- defaulted 5-arg form is the only overload.
-- ------------------------------------------------------------------
alter table public.bimbuck_transfers
  add column if not exists idempotency_key text;
create unique index if not exists bimbuck_transfers_sender_idem_uidx
  on public.bimbuck_transfers (sender_id, idempotency_key)
  where idempotency_key is not null;

drop function if exists public.transfer_bimbucks(uuid, uuid, integer, text);
create or replace function public.transfer_bimbucks(
  _sender_id uuid, _recipient_id uuid, _amount integer,
  _note text default null, _idempotency_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _new_sender_balance integer;
  _transfer_id uuid;
  _sender_name text;
  _recipient_name text;
  _existing record;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role'
     and _sender_id is distinct from auth.uid() then
    raise exception 'Forbidden';
  end if;
  if _amount is null or _amount <= 0 then
    raise exception 'Invalid amount';
  end if;
  if _sender_id = _recipient_id then
    raise exception 'Cannot send to yourself';
  end if;
  if _idempotency_key is not null then
    if length(_idempotency_key) = 0 or length(_idempotency_key) > 200 then
      raise exception 'Invalid idempotency key';
    end if;
    perform pg_advisory_xact_lock(
      hashtextextended(_sender_id::text || ':' || _idempotency_key, 7));
    select id, recipient_id, amount into _existing
      from public.bimbuck_transfers
     where sender_id = _sender_id
       and idempotency_key = _idempotency_key;
    if found then
      select bimbucks into _new_sender_balance
        from public.wallets where user_id = _sender_id;
      return jsonb_build_object(
        'transfer_id', _existing.id,
        'sender_bimbucks', coalesce(_new_sender_balance, 0),
        'duplicate', true);
    end if;
  end if;

  insert into public.wallets (user_id) values (_sender_id)
    on conflict (user_id) do nothing;
  insert into public.wallets (user_id) values (_recipient_id)
    on conflict (user_id) do nothing;

  update public.wallets
    set bimbucks = bimbucks - _amount, updated_at = now()
    where user_id = _sender_id and bimbucks >= _amount
    returning bimbucks into _new_sender_balance;

  if _new_sender_balance is null then
    raise exception 'Insufficient Bimbucks';
  end if;

  update public.wallets
    set bimbucks = bimbucks + _amount, updated_at = now()
    where user_id = _recipient_id;

  insert into public.bimbuck_transfers
    (sender_id, recipient_id, amount, note, idempotency_key)
  values (_sender_id, _recipient_id, _amount, _note, _idempotency_key)
  returning id into _transfer_id;

  select display_name into _sender_name from public.profiles where id = _sender_id;
  select display_name into _recipient_name from public.profiles where id = _recipient_id;

  insert into public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  values (_sender_id, 'bimbuck_transfer_sent', 'Sent to ' || coalesce(_recipient_name, 'Player'), 'bimbucks', -_amount, null);

  insert into public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  values (_recipient_id, 'bimbuck_transfer_received', 'Received from ' || coalesce(_sender_name, 'Player'), 'bimbucks', _amount, null);

  return jsonb_build_object('transfer_id', _transfer_id, 'sender_bimbucks', _new_sender_balance);
end;
$$;
revoke execute on function public.transfer_bimbucks(uuid, uuid, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.transfer_bimbucks(uuid, uuid, integer, text, text)
  to service_role;

-- ------------------------------------------------------------------
-- 158/159: purge in one transaction under a per-item advisory lock
-- that purchase_bmart_item also takes before its purged check.
-- ------------------------------------------------------------------
create or replace function public.purge_bmart_product(_id text, _purged_by uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bmart-purge:' || _id, 3));
  insert into public.bmart_purged_items (id, purged_by)
  values (_id, _purged_by)
  on conflict (id) do update set purged_by = excluded.purged_by;
  delete from public.bmart_products where id = _id;
  delete from public.user_inventory where item_id = _id;
  delete from public.purchase_ledger where item_id = _id;
  update public.user_equipped set card_back_id = null where card_back_id = _id;
  update public.user_equipped set title_id = null where title_id = _id;
  update public.user_equipped set badge_id = null where badge_id = _id;
  update public.user_equipped set badge_id_2 = null where badge_id_2 = _id;
  update public.user_equipped set emblem_id = null where emblem_id = _id;
  update public.user_equipped set emblem_id_2 = null where emblem_id_2 = _id;
  update public.user_equipped set victory_id = null where victory_id = _id;
  update public.user_equipped set background_id = null where background_id = _id;
  update public.user_equipped set tabletop_id = null where tabletop_id = _id;
  update public.user_equipped set table_art_id = null where table_art_id = _id;
end;
$$;
revoke execute on function public.purge_bmart_product(text, uuid)
  from public, anon, authenticated;
grant execute on function public.purge_bmart_product(text, uuid) to service_role;

-- purchase_bmart_item: 20261212030000 body plus the per-item purge
-- lock, taken before the per user+item lock.
create or replace function public.purchase_bmart_item(_user_id uuid, _item_id text, _item_name text, _currency text, _price integer, _kind inventory_kind)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _new_bimbucks integer;
  _new_bimbits integer;
  _prod record;
  _expected_price integer;
  _resolved_kind inventory_kind;
  _resolved_name text;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role'
     and _user_id is distinct from auth.uid() then
    raise exception 'Forbidden';
  end if;
  if _price < 0 then raise exception 'Invalid price'; end if;
  if _currency not in ('bimbucks','bimbits') then raise exception 'Invalid currency'; end if;

  perform pg_advisory_xact_lock(hashtextextended('bmart-purge:' || _item_id, 3));
  perform pg_advisory_xact_lock(
    hashtextextended(_user_id::text || ':' || _item_id, 2));

  select name, price, alt_price, currency, kind, category, hidden
    into _prod
    from public.bmart_products
    where id = _item_id;
  if not found or _prod.hidden then
    raise exception 'That item is no longer available in Bmart.';
  end if;
  if exists (select 1 from public.bmart_purged_items where id = _item_id) then
    raise exception 'That item is no longer available in Bmart.';
  end if;

  _expected_price := case when _currency = _prod.currency then _prod.price else _prod.alt_price end;
  if _expected_price is null or _price is distinct from _expected_price then
    raise exception 'Invalid price';
  end if;

  _resolved_kind := coalesce(_prod.kind, (case _prod.category
    when 'tabletops' then 'tabletop'
    when 'cards' then 'card_back'
    when 'backgrounds' then 'background'
    when 'titles' then 'title'
    when 'victory' then 'victory'
    when 'badges' then 'badge'
    when 'emblems' then 'emblem'
    else null
  end)::inventory_kind);
  if _resolved_kind is null then
    raise exception 'That item cannot be bought';
  end if;
  _resolved_name := coalesce(nullif(btrim(_prod.name), ''), _item_id);

  if exists (
    select 1 from public.user_inventory
    where user_id = _user_id and kind = _resolved_kind and item_id = _item_id
  ) then
    raise exception 'You already own this item';
  end if;

  insert into public.wallets (user_id) values (_user_id)
  on conflict (user_id) do nothing;

  if _currency = 'bimbucks' then
    update public.wallets
      set bimbucks = bimbucks - _expected_price, updated_at = now()
      where user_id = _user_id and bimbucks >= _expected_price
      returning bimbucks, bimbits into _new_bimbucks, _new_bimbits;
  else
    update public.wallets
      set bimbits = bimbits - _expected_price, updated_at = now()
      where user_id = _user_id and bimbits >= _expected_price
      returning bimbucks, bimbits into _new_bimbucks, _new_bimbits;
  end if;

  if _new_bimbucks is null then
    raise exception 'Insufficient %', _currency;
  end if;

  insert into public.user_inventory (user_id, kind, item_id, source)
  values (_user_id, _resolved_kind, _item_id, 'purchase');

  insert into public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  values (_user_id, _item_id, _resolved_name, _currency, _expected_price, _resolved_kind);

  return jsonb_build_object('bimbucks', _new_bimbucks, 'bimbits', _new_bimbits);
end;
$$;
revoke execute on function public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind)
  from public, anon, authenticated;
grant execute on function public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind)
  to service_role;
