-- Bimyah security audit 2026-12-25, SQL/RLS/migrations group.
-- One additive migration. No existing migration file is edited.
-- Ordering: timestamped after the other audit groups' possible
-- 20261225140000-140300 migrations, so the function redefinitions
-- here win if another group redefines the same function. Parent:
-- diff any same-function redefinition in those files against this
-- one before applying, and run security-check.py after applying.
-- Idempotent where sensible (drop policy if exists, create or
-- replace, if not exists, NOT VALID checks).

-- =================================================================
-- #5 HIGH: legacy public.games anyone policies.
-- Admin SELECT policy ("Admins can view all", 20261017011618) stays,
-- so admin counts keep working. Authenticated keeps SELECT grant
-- (RLS limits it to admins); writes become service-role only.
-- =================================================================
drop policy if exists "Anyone can read games" on public.games;
drop policy if exists "Anyone can insert games" on public.games;
drop policy if exists "Anyone can update games" on public.games;
revoke all on public.games from anon;
revoke insert, update, delete on public.games from authenticated;
do $$
begin
  if exists (select 1 from pg_publication_tables
             where pubname = 'supabase_realtime' and schemaname = 'public'
               and tablename = 'games') then
    alter publication supabase_realtime drop table public.games;
  end if;
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.games'::regclass
                   and conname = 'games_state_size_check') then
    alter table public.games add constraint games_state_size_check
      check (octet_length(state::text) <= 262144) not valid;
  end if;
end $$;

-- =================================================================
-- #6 HIGH: user_roles direct writes bypass grant attribution and
-- the derived-admin sweep. Writes now go only through the
-- service-role server function (setAdminRole). SELECT policies stay.
-- NOTE cross-group: any client code still toggling user_roles
-- directly (admin UI) will fail closed until it calls setAdminRole.
-- =================================================================
drop policy if exists "Admins can delete all" on public.user_roles;
drop policy if exists "Admins can insert all" on public.user_roles;
drop policy if exists "Admins can manage roles" on public.user_roles;
revoke insert, update, delete on public.user_roles from anon, authenticated;

-- =================================================================
-- #9 HIGH: email queue wrappers. Revoke from anon/authenticated
-- (not only PUBLIC), allowlist queue names, require service role.
-- =================================================================
create or replace function public.enqueue_email(queue_name text, payload jsonb)
returns bigint
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if queue_name not in ('auth_emails', 'transactional_emails',
                        'auth_emails_dlq', 'transactional_emails_dlq') then
    raise exception 'Unknown queue';
  end if;
  return pgmq.send(queue_name, payload);
exception when undefined_table then
  perform pgmq.create(queue_name);
  return pgmq.send(queue_name, payload);
end;
$$;

create or replace function public.read_email_batch(
  queue_name text, batch_size int, vt int)
returns table(msg_id bigint, read_ct int, message jsonb)
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if queue_name not in ('auth_emails', 'transactional_emails',
                        'auth_emails_dlq', 'transactional_emails_dlq') then
    raise exception 'Unknown queue';
  end if;
  return query select r.msg_id, r.read_ct, r.message
    from pgmq.read(queue_name, vt, batch_size) r;
exception when undefined_table then
  perform pgmq.create(queue_name);
  return;
end;
$$;

create or replace function public.delete_email(queue_name text, message_id bigint)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if queue_name not in ('auth_emails', 'transactional_emails',
                        'auth_emails_dlq', 'transactional_emails_dlq') then
    raise exception 'Unknown queue';
  end if;
  return pgmq.delete(queue_name, message_id);
exception when undefined_table then
  return false;
end;
$$;

create or replace function public.move_to_dlq(
  source_queue text, dlq_name text, message_id bigint, payload jsonb)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare new_id bigint;
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role' then
    raise exception 'Forbidden';
  end if;
  if source_queue not in ('auth_emails', 'transactional_emails',
                          'auth_emails_dlq', 'transactional_emails_dlq')
     or dlq_name not in ('auth_emails_dlq', 'transactional_emails_dlq') then
    raise exception 'Unknown queue';
  end if;
  select pgmq.send(dlq_name, payload) into new_id;
  perform pgmq.delete(source_queue, message_id);
  return new_id;
exception when undefined_table then
  begin
    perform pgmq.create(dlq_name);
  exception when others then
    null;
  end;
  select pgmq.send(dlq_name, payload) into new_id;
  begin
    perform pgmq.delete(source_queue, message_id);
  exception when undefined_table then
    null;
  end;
  return new_id;
end;
$$;

revoke execute on function public.enqueue_email(text, jsonb)
  from public, anon, authenticated;
grant execute on function public.enqueue_email(text, jsonb) to service_role;
revoke execute on function public.read_email_batch(text, int, int)
  from public, anon, authenticated;
grant execute on function public.read_email_batch(text, int, int) to service_role;
revoke execute on function public.delete_email(text, bigint)
  from public, anon, authenticated;
grant execute on function public.delete_email(text, bigint) to service_role;
revoke execute on function public.move_to_dlq(text, text, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.move_to_dlq(text, text, bigint, jsonb)
  to service_role;

-- =================================================================
-- #47 MEDIUM (interim + claim infra): host-forged match results /
-- unproven account binding. Full closure needs the account session
-- to claim its seat and results from the server relay. This adds:
--  (a) room_account_claims + claim_room_account(): the signed-in
--      account session proves ownership of a member token; bind and
--      record then reject any account_id that contradicts a claim.
--      Enforcement of "claim required" is deferred until the client
--      calls claim_room_account for every signed-in seat (see result
--      file, deferred-cross-group), so current flows keep working.
--  (b) a 90 second server-side spacing floor between recorded
--      human-account match results in one room instance (a real
--      match takes minutes), bounding fabricated-record farming.
-- #62 MEDIUM (infra): per-seat binding epoch, incremented on every
-- bind, returned to the host; epoch topics are authorized below.
-- Client must publish/subscribe game:<code>:state:<seat>:<epoch>
-- and stop using the legacy topic (deferred-cross-group).
-- =================================================================
create table if not exists public.room_account_claims (
  code text not null,
  token_hash text not null,
  account_id uuid not null,
  claimed_at timestamptz not null default now(),
  primary key (code, token_hash)
);
alter table public.room_account_claims enable row level security;
revoke all on public.room_account_claims from public, anon, authenticated;
grant select, insert, update, delete on public.room_account_claims
  to service_role;

create table if not exists public.game_seat_epochs (
  code text not null,
  seat_id text not null,
  epoch bigint not null default 1,
  updated_at timestamptz not null default now(),
  primary key (code, seat_id)
);
alter table public.game_seat_epochs enable row level security;
revoke all on public.game_seat_epochs from public, anon, authenticated;
grant select, insert, update, delete on public.game_seat_epochs
  to service_role;

create or replace function public.claim_room_account(
  p_code text, p_token_hash text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or p_token_hash is null or length(p_token_hash) > 128 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if exists (select 1 from auth.users
             where id = auth.uid() and coalesce(is_anonymous, false)) then
    return jsonb_build_object('ok', false, 'reason', 'anonymous');
  end if;
  if not exists (select 1 from public.game_room_members
                 where code = p_code and token_hash = p_token_hash) then
    return jsonb_build_object('ok', false, 'reason', 'unknown_member');
  end if;
  insert into public.room_account_claims (code, token_hash, account_id)
  values (p_code, p_token_hash, auth.uid())
  on conflict (code, token_hash) do update
    set account_id = excluded.account_id, claimed_at = now();
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.claim_room_account(text, text)
  from public, anon;
grant execute on function public.claim_room_account(text, text)
  to authenticated, service_role;

create or replace function public.bind_game_seat(
  p_code text, p_token_hash text, p_seat_id text, p_account_id uuid
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid;
  v_epoch bigint;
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
  -- #47: a claim by the account session itself outranks the host.
  if p_account_id is not null and exists (
       select 1 from public.room_account_claims c
        where c.code = p_code and c.token_hash = p_token_hash
          and c.account_id <> p_account_id) then
    return jsonb_build_object('ok', false, 'reason', 'account_mismatch');
  end if;
  update public.game_room_members
    set seat_id = null, role = 'pending', account_id = null, updated_at = now()
    where code = p_code and seat_id = p_seat_id and auth_uid <> v_uid;
  update public.game_room_members
    set seat_id = p_seat_id, role = 'player', account_id = p_account_id,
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

-- Epoch state topics: game:<code>:state:<seat>:<epoch>. The legacy
-- topic stays authorized for the current seat owner during client
-- transition; remove it once the client publishes epoch topics only.
create or replace function public.room_topic_can_receive(p_topic text)
returns boolean
language sql security definer set search_path = public stable
as $$
  select exists (
    select 1
    from public.game_rooms r
    where r.code = split_part(p_topic, ':', 2)
      and r.expires_at > now()
      and p_topic ~ '^game:[0-9]{4}:(intents|state:[A-Za-z0-9_-]{1,64}(:[0-9]{1,18})?)$'
      and (
        (split_part(p_topic, ':', 3) = 'intents' and r.host_uid = auth.uid())
        or (split_part(p_topic, ':', 3) = 'state' and r.host_uid = auth.uid())
        or (
          split_part(p_topic, ':', 3) = 'state'
          and split_part(p_topic, ':', 4) = 'spectators'
          and exists (
            select 1 from public.game_room_members m
            where m.code = r.code and m.auth_uid = auth.uid()
          )
        )
        or (
          split_part(p_topic, ':', 3) = 'state'
          and split_part(p_topic, ':', 4) <> 'spectators'
          and exists (
            select 1 from public.game_room_members m
            where m.code = r.code and m.auth_uid = auth.uid()
              and m.seat_id = split_part(p_topic, ':', 4)
          )
          and (
            split_part(p_topic, ':', 5) = ''
            or exists (
              select 1 from public.game_seat_epochs e
              where e.code = r.code
                and e.seat_id = split_part(p_topic, ':', 4)
                and e.epoch::text = split_part(p_topic, ':', 5)
            )
          )
        )
      )
  );
$$;

create or replace function public.room_topic_can_send(p_topic text)
returns boolean
language sql security definer set search_path = public stable
as $$
  select exists (
    select 1
    from public.game_rooms r
    where r.code = split_part(p_topic, ':', 2)
      and r.expires_at > now()
      and p_topic ~ '^game:[0-9]{4}:(intents|state:[A-Za-z0-9_-]{1,64}(:[0-9]{1,18})?)$'
      and (
        (
          split_part(p_topic, ':', 3) = 'intents'
          and exists (
            select 1 from public.game_room_members m
            where m.code = r.code and m.auth_uid = auth.uid()
          )
        )
        or (
          split_part(p_topic, ':', 3) = 'state'
          and r.host_uid = auth.uid()
        )
      )
  );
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
      -- #47: if the host account claimed its seat, the recorded host
      -- account must be that account.
      if exists (
        select 1
          from public.game_room_members m
          join public.room_account_claims c
            on c.code = m.code and c.token_hash = m.token_hash
         where m.code = p_code and m.seat_id = v_seat_id
           and (v_account is null or c.account_id <> v_account::uuid)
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

-- =================================================================
-- #48 MEDIUM: rehost/create demote a non-host holding the host seat.
-- #143 LOW: a replacement room never inherits a public listing.
-- #186 LOW: global active-room ceiling + global create budget
-- (per-uid caps do not bind guest-session Sybils). Ceiling 2000
-- active rooms and 1000 creations/hour are far above current legit
-- volume; an attacker can still deny creation by exhausting them,
-- which is the named tradeoff until codes lengthen or guest signup
-- is IP-limited (product decision, codes stay 4 digits per Ronya).
-- =================================================================
create or replace function public.create_game_room(
  p_code text, p_host_seat text, p_token_hash text,
  p_rehost_token_hash text default null
) returns jsonb
language plpgsql security definer set search_path = public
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
    if (select count(*) from public.game_rooms
         where expires_at > now()) >= 2000 then
      return jsonb_build_object('ok', false, 'reason', 'too_many_rooms');
    end if;
    if not public.check_rate_limit(
         'room-create:' || auth.uid()::text, 30, 3600) then
      return jsonb_build_object('ok', false, 'reason', 'rate_limited');
    end if;
    if not public.check_rate_limit('room-create:global', 1000, 3600) then
      return jsonb_build_object('ok', false, 'reason', 'rate_limited');
    end if;
    delete from public.game_match_results where code = p_code;
    -- #143: no live room existed for this code, so any listing for it
    -- belongs to a previous instance. Drop it, plus stale claims and
    -- seat epochs from that instance.
    delete from public.public_matches where game_id = p_code;
    delete from public.room_account_claims where code = p_code;
    delete from public.game_seat_epochs where code = p_code;
    insert into public.game_rooms
      (code, host_uid, host_seat_id,
       rehost_token_hash, rehost_token_expires_at)
    values
      (p_code, auth.uid(), p_host_seat, p_rehost_token_hash,
       case when p_rehost_token_hash is not null
            then now() + interval '6 hours' else null end)
    returning * into v_room;
  end if;
  -- #48: clear any other member squatting the host seat first.
  if p_host_seat is not null then
    update public.game_room_members
      set seat_id = null, role = 'pending', account_id = null,
          updated_at = now()
      where code = p_code and seat_id = p_host_seat
        and auth_uid <> auth.uid();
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

-- =================================================================
-- #63 MEDIUM: global join-attempt budget. Counted for every
-- non-member attempt (hit or miss) before the outcome is revealed,
-- so exhausting it gives rate_limited for both and no oracle.
-- Existing members rejoin without consuming the budget. Tradeoff:
-- an attacker can exhaust 3000/hour and deny new joins for up to
-- an hour; that is the cost of a 4-digit code with no per-IP limit.
-- =================================================================
create or replace function public.join_game_room(
  p_code text, p_role text, p_seat_id text, p_token_hash text
) returns jsonb
language plpgsql security definer set search_path = public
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
  if found then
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
  end if;
  if not public.check_rate_limit('room-join-attempt:global', 3000, 3600) then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  if v_room.code is null then
    if not public.check_rate_limit(
         'room-join-miss:' || auth.uid()::text, 30, 3600) then
      return jsonb_build_object('ok', false, 'reason', 'rate_limited');
    end if;
    return jsonb_build_object('ok', false, 'reason', 'not_found');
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

-- =================================================================
-- #185 LOW is superseded for guard_profile_update/add_custom_card_back
-- (20261218000000 already routes both through has_bimyah_plus, and
-- #61's null-wallet bug is fixed there too). Remaining primitive:
-- has_bimyah_plus must honor the revoked_at tombstone.
-- =================================================================
create or replace function public.has_bimyah_plus(_user_id uuid)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
begin
  if coalesce(auth.role(), 'service_role') <> 'service_role'
     and _user_id is distinct from auth.uid()
     and not exists (
       select 1 from public.user_roles
       where user_id = auth.uid() and role = 'admin'
     ) then
    return false;
  end if;
  return exists (
    select 1 from public.subscriptions
    where user_id = _user_id
      and status = 'active'
      and revoked_at is null
      and (
        plan = 'lifetime'
        or current_period_end is null
        or current_period_end > now()
      )
  );
end;
$$;

-- =================================================================
-- #130 LOW: per-user storage quota on avatars/card-backs.
-- 60 objects and 100 MB per user folder per bucket. Service-role
-- uploads (no auth.uid) are exempt. Existing over-quota users keep
-- their files; new uploads block until they delete some.
-- =================================================================
create or replace function public.guard_storage_quota()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_folder text := split_part(new.name, '/', 1);
  v_count bigint;
  v_bytes bigint;
begin
  if new.bucket_id not in ('avatars', 'card-backs')
     or auth.uid() is null
     or v_folder <> auth.uid()::text then
    return new;
  end if;
  perform pg_advisory_xact_lock(
    hashtext('storage-quota:' || new.bucket_id || ':' || v_folder));
  select count(*),
         coalesce(sum(coalesce((metadata ->> 'size')::bigint, 0)), 0)
    into v_count, v_bytes
    from storage.objects
   where bucket_id = new.bucket_id
     and split_part(name, '/', 1) = v_folder;
  if v_count >= 60 then
    raise exception 'Storage quota reached. Delete an old upload first.';
  end if;
  if v_bytes + coalesce((new.metadata ->> 'size')::bigint, 0)
       > 104857600 then
    raise exception 'Storage quota reached. Delete an old upload first.';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_storage_quota()
  from public, anon, authenticated;
drop trigger if exists guard_storage_quota on storage.objects;
create trigger guard_storage_quota
  before insert on storage.objects
  for each row execute function public.guard_storage_quota();

-- #183 LOW (partial): buckets already exclude SVG; re-assert the
-- declared-type allowlists and per-file caps in case live bucket
-- config drifted. Content sniffing itself needs the storage
-- service nosniff fact / upload re-encoding (deferred, see result).
update storage.buckets
   set allowed_mime_types = array['image/png','image/jpeg','image/webp','image/gif'],
       file_size_limit = 2097152
 where id = 'avatars';
update storage.buckets
   set allowed_mime_types = array['image/png','image/jpeg','image/webp'],
       file_size_limit = 5242880
 where id = 'card-backs';

-- #131 LOW: bound user_keybinds.bindings size.
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conrelid = 'public.user_keybinds'::regclass
                   and conname = 'user_keybinds_bindings_size_check') then
    alter table public.user_keybinds
      add constraint user_keybinds_bindings_size_check
      check (octet_length(bindings::text) <= 16384) not valid;
  end if;
end $$;

-- =================================================================
-- #132 + #138 LOW: serialize display-name skeleton selection with
-- an advisory lock shared by signup and profile rename, and try a
-- unique skeleton index (skipped with a notice if legacy duplicates
-- exist; parent dedupes then creates it).
-- =================================================================
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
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
  perform pg_advisory_xact_lock(hashtext(
    'display-name:' || public.display_name_skeleton(base_name)));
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
  insert into public.profiles (id, display_name, avatar_url)
  values (new.id, candidate, null)
  on conflict (id) do nothing;
  insert into public.user_roles (user_id, role)
  values (new.id, 'user')
  on conflict (user_id, role) do nothing;
  return new;
end;
$$;

create or replace function public.guard_profile_update()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.display_name := public.sanitize_display_name(new.display_name);
    if new.display_name = '' then
      new.display_name := 'Player';
    end if;
    perform pg_advisory_xact_lock(hashtext(
      'display-name:' || public.display_name_skeleton(new.display_name)));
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
    perform pg_advisory_xact_lock(hashtext(
      'display-name:' || public.display_name_skeleton(new.display_name)));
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

do $$
begin
  create unique index if not exists profiles_display_name_skeleton_uidx
    on public.profiles (public.display_name_skeleton(display_name));
exception when others then
  raise notice 'profiles skeleton unique index skipped: %', sqlerrm;
end $$;

-- =================================================================
-- #133 LOW (additive half): admin-only recipient list RPC so the
-- admin client can stop selecting recipient_user_ids directly.
-- The column revoke itself is deferred-cross-group: the bell's
-- contains() filter and the admin tab still read the column with a
-- user JWT today, so revoking now would break both (see result).
-- =================================================================
create or replace function public.admin_bulletin_recipients()
returns table(bulletin_id uuid, recipient_user_ids uuid[])
language plpgsql security definer set search_path = public
as $$
begin
  if not public.has_role(auth.uid(), 'admin') then
    raise exception 'Forbidden';
  end if;
  return query
    select b.id, b.recipient_user_ids from public.bulletins b;
end;
$$;
revoke execute on function public.admin_bulletin_recipients()
  from public, anon;
grant execute on function public.admin_bulletin_recipients()
  to authenticated, service_role;

-- #134 LOW: presence only for accepted friends, plus the pending
-- addressee viewing the requester (what pending-request lists need).
drop policy if exists "Presence viewable by friends" on public.user_presence;
create policy "Presence viewable by friends" on public.user_presence
  for select to authenticated
  using (
    auth.uid() = user_id
    or exists (
      select 1 from public.friendships f
      where (
              f.status = 'accepted'
              and ((f.requester_id = auth.uid() and f.addressee_id = user_id)
                or (f.addressee_id = auth.uid() and f.requester_id = user_id))
            )
         or (f.status = 'pending'
             and f.addressee_id = auth.uid()
             and f.requester_id = user_id)
    )
  );

-- =================================================================
-- #135 + #140 LOW: link redemption honors app_metadata bindings;
-- unlink kills outstanding codes and clears metadata everywhere;
-- one live unredeemed code per external id (partial unique index,
-- after expiring/deduping existing rows). Concurrent code creation
-- now fails closed on the index instead of leaving two live codes.
-- =================================================================
delete from public.discord_link_codes
 where redeemed_at is null and expires_at <= now();
delete from public.yapin_link_codes
 where redeemed_at is null and expires_at <= now();
delete from public.discord_link_codes c
 using public.discord_link_codes newer
 where c.redeemed_at is null and newer.redeemed_at is null
   and c.discord_user_id = newer.discord_user_id
   and (c.created_at, c.code) < (newer.created_at, newer.code);
delete from public.yapin_link_codes c
 using public.yapin_link_codes newer
 where c.redeemed_at is null and newer.redeemed_at is null
   and c.yapin_user_id = newer.yapin_user_id
   and (c.created_at, c.code) < (newer.created_at, newer.code);
create unique index if not exists discord_link_codes_live_uidx
  on public.discord_link_codes (discord_user_id)
  where redeemed_at is null;
create unique index if not exists yapin_link_codes_live_uidx
  on public.yapin_link_codes (yapin_user_id)
  where redeemed_at is null;

create or replace function public.preview_discord_link(p_code text)
returns jsonb
language plpgsql security definer set search_path = public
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
  if exists (select 1 from public.discord_links
             where discord_user_id = v_code.discord_user_id)
     or exists (select 1 from auth.users
                where id <> v_uid
                  and (raw_app_meta_data ->> 'discord_id' = v_code.discord_user_id
                    or raw_user_meta_data ->> 'discord_id' = v_code.discord_user_id)) then
    return jsonb_build_object('ok', false, 'error', 'discord_taken');
  end if;
  return jsonb_build_object('ok', true, 'discord_username', v_code.discord_username);
end;
$$;

create or replace function public.redeem_discord_link(p_code text)
returns jsonb
language plpgsql security definer set search_path = public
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
  if exists (select 1 from public.discord_links
             where discord_user_id = v_code.discord_user_id)
     or exists (select 1 from auth.users
                where id <> v_uid
                  and (raw_app_meta_data ->> 'discord_id' = v_code.discord_user_id
                    or raw_user_meta_data ->> 'discord_id' = v_code.discord_user_id)) then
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

create or replace function public.unlink_discord()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_session uuid;
  v_discord_ids text[];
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
  select coalesce(array_agg(distinct did), '{}') into v_discord_ids
    from (
      select discord_user_id as did from public.discord_links
       where bimyah_user_id = v_uid
      union
      select raw_app_meta_data ->> 'discord_id' from auth.users
       where id = v_uid and raw_app_meta_data ->> 'discord_id' is not null
      union
      select raw_user_meta_data ->> 'discord_id' from auth.users
       where id = v_uid and raw_user_meta_data ->> 'discord_id' is not null
    ) s;
  delete from public.discord_links
   where bimyah_user_id = v_uid
      or discord_user_id = any (v_discord_ids);
  -- #140: outstanding codes for this Discord id die with the unlink.
  delete from public.discord_link_codes
   where discord_user_id = any (v_discord_ids)
     and redeemed_at is null;
  -- #135: clear the metadata binding on every account carrying it,
  -- not only the caller, so exchange cannot resurrect an orphan.
  update auth.users
     set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'discord_id',
         raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'discord_id'
   where id = v_uid
      or raw_app_meta_data ->> 'discord_id' = any (v_discord_ids)
      or raw_user_meta_data ->> 'discord_id' = any (v_discord_ids);
  delete from auth.refresh_tokens
   where user_id = v_uid::text
     and (v_session is null or session_id is distinct from v_session);
  delete from auth.sessions
   where user_id = v_uid
     and (v_session is null or id is distinct from v_session);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.unlink_discord_by_id(p_discord_user_id text)
returns jsonb
language plpgsql security definer set search_path = public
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
  delete from public.discord_link_codes
   where discord_user_id = p_discord_user_id
     and redeemed_at is null;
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
  select coalesce(array_agg(distinct yapin_user_id), '{}') into v_yapin_ids
    from public.yapin_links where bimyah_user_id = v_uid;
  delete from public.yapin_links where bimyah_user_id = v_uid;
  delete from public.yapin_link_codes
   where yapin_user_id = any (v_yapin_ids)
     and redeemed_at is null;
  return jsonb_build_object('ok', true);
end;
$$;

-- #136 LOW: bounded global purge of expired rate_limit_events on
-- every check, not only the caller's bucket.
create index if not exists rate_limit_events_created_at_idx
  on public.rate_limit_events (created_at);
create or replace function public.check_rate_limit(
  p_key text, p_limit integer, p_window_seconds integer)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  if p_key is null or p_limit is null or p_limit <= 0
     or p_window_seconds is null or p_window_seconds <= 0 then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtext(p_key));
  select count(*) into v_count
    from public.rate_limit_events
   where bucket_key = p_key
     and created_at > now() - make_interval(secs => p_window_seconds);
  if v_count >= p_limit then
    return false;
  end if;
  insert into public.rate_limit_events (bucket_key) values (p_key);
  delete from public.rate_limit_events
   where id in (
     select id from public.rate_limit_events
      where created_at < now() - interval '8 days'
      order by created_at
      limit 500
   );
  return true;
end;
$$;

-- #137 LOW: serialize the global link-attempt cap across users.
-- Lock order is always global-then-user to avoid deadlocks.
create or replace function public.link_attempt_allowed(p_platform text)
returns boolean
language plpgsql security definer set search_path = public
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
  perform pg_advisory_xact_lock(hashtext('link-global:' || p_platform));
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

-- #141 LOW: watch_pings anon read scoped to recent unhandled rows;
-- bounded purge of handled/old rows on insert.
revoke select on public.watch_pings from authenticated;
drop policy if exists "watch_pings anon select" on public.watch_pings;
create policy "watch_pings anon select" on public.watch_pings
  for select to anon
  using (handled = false and created_at > now() - interval '2 days');
create or replace function public.purge_watch_pings()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  delete from public.watch_pings
   where id in (
     select id from public.watch_pings
      where (handled and created_at < now() - interval '7 days')
         or created_at < now() - interval '30 days'
      order by created_at
      limit 500
   );
  return new;
end;
$$;
revoke all on function public.purge_watch_pings()
  from public, anon, authenticated;
drop trigger if exists purge_watch_pings on public.watch_pings;
create trigger purge_watch_pings
  after insert on public.watch_pings
  for each row execute function public.purge_watch_pings();

-- #142 LOW: only a verified claim consumes a share post URL.
-- Pending/rejected claims no longer squat it. Approving a pending
-- claim whose URL another verified claim took will hit the unique
-- index and surface as an admin error instead of double-awarding.
drop index if exists public.screenshot_share_claims_post_url_uidx;
create unique index screenshot_share_claims_post_url_uidx
  on public.screenshot_share_claims (post_url)
  where post_url is not null and verification_status = 'verified';

-- #184 LOW: bound anonymous share_events volume in the database
-- (global 5000/hour, per named user 100/hour) and prune rows older
-- than 180 days in bounded batches on insert.
create or replace function public.guard_share_events()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_count bigint;
begin
  perform pg_advisory_xact_lock(hashtext('share-events:global'));
  select count(*) into v_count
    from public.share_events
   where created_at > now() - interval '1 hour';
  if v_count >= 5000 then
    raise exception 'Share event rate limit reached';
  end if;
  if new.user_id is not null then
    select count(*) into v_count
      from public.share_events
     where user_id = new.user_id
       and created_at > now() - interval '1 hour';
    if v_count >= 100 then
      raise exception 'Share event rate limit reached';
    end if;
  end if;
  delete from public.share_events
   where id in (
     select id from public.share_events
      where created_at < now() - interval '180 days'
      order by created_at
      limit 500
   );
  return new;
end;
$$;
revoke all on function public.guard_share_events()
  from public, anon, authenticated;
drop trigger if exists guard_share_events on public.share_events;
create trigger guard_share_events
  before insert on public.share_events
  for each row execute function public.guard_share_events();

-- Deploy-time security advisor triage (2026-12-25): pin search_path
-- on the two functions the linter flagged as mutable.
alter function public.sanitize_display_name(text) set search_path = public;
alter function public.display_name_skeleton(text) set search_path = public;
