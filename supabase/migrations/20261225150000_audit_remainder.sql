-- Bimyah security audit 2026-12-25, remainder batch.
-- #133 bulletin recipient column lockdown, #39/#122 PayPal refund
-- tombstones, #179 Discord room instance id, #74 Yapin reauth,
-- #47 claim-derived seat accounts, #49 raw rehost token,
-- #77 purchase category gate, #163 atomic share approval.

-- #133: targeted bulletin ids for the caller, without exposing
-- the co-recipient list.
create or replace function public.my_targeted_bulletin_ids()
returns table(bulletin_id uuid)
language sql security definer set search_path = public stable
as $$
  select b.id from public.bulletins b
   where auth.uid() is not null
     and b.recipient_user_ids @> array[auth.uid()];
$$;
revoke execute on function public.my_targeted_bulletin_ids()
  from public, anon;
grant execute on function public.my_targeted_bulletin_ids()
  to authenticated, service_role;

-- The client switch ships with this migration (BulletinBell via
-- the RPC above, BulletinsAdminTab via admin_bulletin_recipients).
-- Writes keep their column privileges; only SELECT is revoked.
-- Column revoke alone does nothing while the table-level SELECT
-- grant stands, so swap it for per-column grants on every other
-- column. TRUNCATE bypasses RLS and goes too.
revoke select, truncate, references, trigger on public.bulletins
  from anon, authenticated;
grant select (id, author_id, title, content_html, media_url,
              delivery, created_at, updated_at)
  on public.bulletins to anon, authenticated;

-- #39/#122: every PayPal refund recorded idempotently by refund
-- id. A refund before any payment row tombstones the capture;
-- partial refunds accumulate against the captured total.
create table if not exists public.paypal_refund_tombstones (
  id uuid primary key default gen_random_uuid(),
  capture_id text not null,
  refund_id text not null unique,
  amount_cents integer not null,
  currency text not null,
  created_at timestamptz not null default now()
);
create index if not exists paypal_refund_tombstones_capture_idx
  on public.paypal_refund_tombstones (capture_id);
alter table public.paypal_refund_tombstones enable row level security;
revoke all on public.paypal_refund_tombstones
  from public, anon, authenticated;
grant select, insert, update, delete
  on public.paypal_refund_tombstones to service_role;

-- #179: Discord-hosted rooms carry a room instance id like web
-- and relay rooms, so stale reentry codes cannot auto-reclaim a
-- seat in a reused code.
alter table public.discord_games
  add column if not exists instance_id uuid
    not null default gen_random_uuid();

-- #74: Yapin link/unlink need a fresh session, same gate as
-- Discord (#13). discord_link_reauth_ok is the shared
-- session-freshness check despite the name.
create or replace function public.redeem_yapin_link(p_code text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.yapin_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.discord_link_reauth_ok() then
    return jsonb_build_object('ok', false, 'error', 'reauth_required');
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

create or replace function public.unlink_yapin()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_yapin_ids uuid[];
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if not public.discord_link_reauth_ok() then
    return jsonb_build_object('ok', false, 'error', 'reauth_required');
  end if;
  select coalesce(array_agg(distinct yapin_user_id), '{}') into v_yapin_ids
    from public.yapin_links where bimyah_user_id = v_uid;
  delete from public.yapin_links where bimyah_user_id = v_uid;
  delete from public.yapin_link_codes
   where yapin_user_id = any (v_yapin_ids)
     and redeemed_at is null;
  return jsonb_build_object('ok', true);
end;
$$;

-- #163: atomic share-claim approval.
create or replace function public.approve_share_claim(
  p_claim_id uuid, p_reviewer uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_user uuid;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  select user_id into v_user
    from public.screenshot_share_claims
   where id = p_claim_id and verification_status = 'pending_review'
   for update;
  if not found then
    return 'already_reviewed';
  end if;
  if not exists (select 1 from public.profiles where id = v_user) then
    return 'no_account';
  end if;
  update public.screenshot_share_claims
     set verification_status = 'verified',
         verified_at = now(),
         reviewed_by = p_reviewer,
         reviewed_at = now()
   where id = p_claim_id;
  insert into public.wallets (user_id, bimbits)
  values (v_user, 50)
  on conflict (user_id) do update
    set bimbits = public.wallets.bimbits + 50, updated_at = now();
  return 'approved';
end;
$$;
revoke execute on function public.approve_share_claim(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.approve_share_claim(uuid, uuid)
  to service_role;

create or replace function public.claim_seat_account(
  p_code text, p_token_hash text, p_seat_id text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null
     or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
     or p_code is null or p_code !~ '^[0-9]{4}$'
     or p_token_hash is null or length(p_token_hash) > 128
     or p_seat_id is null or p_seat_id !~ '^[A-Za-z0-9_-]{1,64}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if not exists (select 1 from public.game_rooms
                 where code = p_code and expires_at > now()) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  update public.game_room_members
    set account_id = v_uid, updated_at = now()
    where code = p_code
      and token_hash = p_token_hash
      and seat_id = p_seat_id
      and role in ('player', 'host');
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'unknown_seat');
  end if;
  -- Keep the claim ledger in step (#47 remainder): bind and
  -- record derive the seat account from this claim.
  insert into public.room_account_claims (code, token_hash, account_id)
  values (p_code, p_token_hash, v_uid)
  on conflict (code, token_hash) do update
    set account_id = excluded.account_id, claimed_at = now();
  return jsonb_build_object('ok', true, 'seat_id', p_seat_id,
                            'account_id', v_uid);
end;
$$;

create or replace function public.bind_game_seat(
  p_code text, p_token_hash text, p_seat_id text, p_account_id uuid
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid;
  v_epoch bigint;
  v_account uuid;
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
  -- #47 remainder: the bound account comes only from the account
  -- session's own claim. A host-supplied p_account_id is ignored,
  -- so a modified host cannot stamp an arbitrary account on a seat.
  select c.account_id into v_account
    from public.room_account_claims c
   where c.code = p_code and c.token_hash = p_token_hash;
  update public.game_room_members
    set seat_id = null, role = 'pending', account_id = null, updated_at = now()
    where code = p_code and seat_id = p_seat_id and auth_uid <> v_uid;
  update public.game_room_members
    set seat_id = p_seat_id, role = 'player', account_id = v_account,
        updated_at = now()
    where code = p_code and auth_uid = v_uid;
  insert into public.game_seat_epochs (code, seat_id, epoch)
  values (p_code, p_seat_id, 1)
  on conflict (code, seat_id) do update
    set epoch = public.game_seat_epochs.epoch + 1, updated_at = now()
  returning epoch into v_epoch;
  return jsonb_build_object('ok', true, 'seat_id', p_seat_id,
                            'epoch', v_epoch);
end;
$$;

create or replace function public.record_match_result(
  p_code text, p_match_number int, p_winner_seat text,
  p_champion_seat text, p_mode text, p_point_limit int,
  p_duration_ms int, p_seats jsonb
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_seat jsonb;
  v_seats jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
  v_seat_id text;
  v_account text;
  v_human_accounts int := 0;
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
      -- #47 remainder: the recorded host account must be the
      -- claim-stamped member account, exactly like every other
      -- seat. A host naming an arbitrary account records nothing.
      if v_account is not null and not exists (
        select 1
          from public.game_room_members m
         where m.code = p_code and m.seat_id = v_seat_id
           and m.role in ('player', 'host')
           and m.account_id = v_account::uuid
      ) then
        return jsonb_build_object('ok', false, 'reason', 'account_mismatch');
      end if;
    elsif not exists (
      select 1 from public.game_room_members m
       where m.code = p_code and m.seat_id = v_seat_id
         and m.role in ('player', 'host')
         and (v_account is null or m.account_id = v_account::uuid)
    ) then
      return jsonb_build_object('ok', false, 'reason', 'invalid');
    elsif exists (
      select 1
        from public.game_room_members m
        join public.room_account_claims c
          on c.code = m.code and c.token_hash = m.token_hash
       where m.code = p_code and m.seat_id = v_seat_id
         and v_account is not null
         and c.account_id <> v_account::uuid
    ) then
      return jsonb_build_object('ok', false, 'reason', 'account_mismatch');
    end if;
    if v_account is not null
       and not coalesce((v_seat ->> 'is_bot')::boolean, false) then
      v_human_accounts := v_human_accounts + 1;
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
  -- #47 interim spacing: reward-bearing (2+ human accounts) results
  -- cannot be recorded faster than one per 90 seconds per room
  -- instance, and the first not within 90 seconds of room creation.
  if v_human_accounts >= 2 then
    if v_room.created_at > now() - interval '90 seconds'
       or exists (select 1 from public.game_match_results r
                   where r.code = p_code
                     and r.room_instance_id = v_room.instance_id
                     and r.created_at > now() - interval '90 seconds') then
      return jsonb_build_object('ok', false, 'reason', 'too_soon');
    end if;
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

create or replace function public.rehost_game_room(
  p_code text, p_host_seat text, p_token_hash text,
  p_rehost_token_hash text, p_new_rehost_token_hash text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
  v_expires timestamptz;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or p_host_seat is null or p_host_seat !~ '^[A-Za-z0-9_-]{1,64}$'
     or (p_token_hash is not null and length(p_token_hash) > 128)
     or p_rehost_token_hash is null
     or p_rehost_token_hash !~ '^[A-Za-z0-9_-]{16,128}$'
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
    -- #49: p_rehost_token_hash now carries the RAW token and is
    -- digested here; the stored hash alone is no longer a bearer
    -- credential. Rooms created before this change keep working:
    -- their stored hash is sha256(raw) either way.
    if v_room.rehost_token_hash is null
       or v_room.rehost_token_hash <>
            encode(extensions.digest(p_rehost_token_hash, 'sha256'), 'hex')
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
  -- #48: a non-host member bound to the host seat must not block
  -- the host insert on the unique (code, seat_id) index.
  update public.game_room_members
    set seat_id = null, role = 'pending', account_id = null,
        updated_at = now()
    where code = p_code and seat_id = p_host_seat
      and auth_uid <> auth.uid();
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

create or replace function public.purchase_bmart_item(_user_id uuid, _item_id text, _item_name text, _currency text, _price integer, _kind inventory_kind)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  _cat record;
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

  -- Category gate inside the RPC (#77 remainder): the web and
  -- Discord pre-checks race an admin hiding or gating the
  -- category between check and purchase.
  if _prod.category is not null then
    select requires_plus, hidden into _cat
      from public.bmart_custom_categories
     where id = _prod.category;
    if not found and _prod.category not in
         ('tabletops','cards','backgrounds','titles','victory',
          'badges','emblems','bplus_rewards') then
      raise exception 'That item is no longer available in Bmart.';
    end if;
    if found and _cat.hidden then
      raise exception 'That item is no longer available in Bmart.';
    end if;
    if (found and _cat.requires_plus)
       or _prod.category = 'bplus_rewards' then
      if not public.has_bimyah_plus(_user_id) then
        raise exception 'Bimyah!+ membership is required to purchase items in this category.';
      end if;
    end if;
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
