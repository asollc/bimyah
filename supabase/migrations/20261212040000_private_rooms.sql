-- Hidden cards + server-recorded match results (Ronya decisions
-- 2026-12-12, Option A in the hidden-cards design doc).
--
-- Rooms move from one public broadcast channel (every client got the
-- full GameState, hidden cards included) to private Realtime topics:
--   game:<code>:intents            members publish, only host receives
--   game:<code>:state:<seat_id>    only that seat receives, host sends
--   game:<code>:state:spectators   any member receives the redacted
--                                  spectator view, host sends
-- Membership lives in game_rooms/game_room_members and is managed only
-- through the SECURITY DEFINER RPCs below. Guests get an anonymous
-- Supabase session (enabled in Auth settings) so every participant has
-- an auth.uid() without an account prompt. Broadcast does not expose
-- the sender to the host, so each member also holds a random member
-- token (only its SHA-256 hash is stored); intents carry the token and
-- the host binds the intent actor to the seat that token owns.
--
-- Anonymous guest cleanup: pg_cron deletes anonymous auth users older
-- than 7 days daily, and expired rooms hourly.

create table if not exists public.game_rooms (
  code text primary key check (code ~ '^[0-9]{4}$'),
  host_uid uuid not null,
  host_seat_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '6 hours'
);

create table if not exists public.game_room_members (
  code text not null references public.game_rooms(code) on delete cascade,
  auth_uid uuid not null,
  seat_id text,
  role text not null check (role in ('host','player','spectator','pending')),
  account_id uuid,
  token_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (code, auth_uid)
);
create unique index if not exists game_room_members_seat_uidx
  on public.game_room_members (code, seat_id) where seat_id is not null;
create index if not exists game_room_members_token_idx
  on public.game_room_members (code, token_hash) where token_hash is not null;

-- Host-recorded match results: the host client records the decided
-- match (winner, seats, accounts) here at the win transition, and
-- reportMatchForChallenges derives rewards/stats from this record
-- instead of trusting each reporter's payload. First record wins;
-- later records for the same code+match are ignored so history cannot
-- be rewritten after a Play Again reset reuses match_number 1.
create table if not exists public.game_match_results (
  code text not null check (code ~ '^[0-9]{4}$'),
  match_number int not null check (match_number >= 1),
  winner_seat text,
  champion_seat text,
  mode text not null default 'standard',
  point_limit int,
  duration_ms int,
  seats jsonb not null default '[]'::jsonb,
  recorded_by uuid,
  created_at timestamptz not null default now(),
  primary key (code, match_number)
);

alter table public.game_rooms enable row level security;
alter table public.game_room_members enable row level security;
alter table public.game_match_results enable row level security;
revoke all on public.game_rooms from anon, authenticated;
revoke all on public.game_room_members from anon, authenticated;
revoke all on public.game_match_results from anon, authenticated;
grant all on public.game_rooms to service_role;
grant all on public.game_room_members to service_role;
grant all on public.game_match_results to service_role;

-- ===== Realtime topic authorization helpers =====
create or replace function public.room_topic_can_receive(p_topic text)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1
    from public.game_rooms r
    where r.code = split_part(p_topic, ':', 2)
      and r.expires_at > now()
      and p_topic ~ '^game:[0-9]{4}:(intents|state:[A-Za-z0-9_-]{1,64})$'
      and (
        (split_part(p_topic, ':', 3) = 'intents' and r.host_uid = auth.uid())
        -- The host may also subscribe to state topics so it can publish
        -- over the websocket instead of REST per seat per tick; it
        -- already holds the full authoritative state.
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
        )
      )
  );
$$;

create or replace function public.room_topic_can_send(p_topic text)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1
    from public.game_rooms r
    where r.code = split_part(p_topic, ':', 2)
      and r.expires_at > now()
      and p_topic ~ '^game:[0-9]{4}:(intents|state:[A-Za-z0-9_-]{1,64})$'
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

revoke all on function public.room_topic_can_receive(text) from public, anon;
revoke all on function public.room_topic_can_send(text) from public, anon;
grant execute on function public.room_topic_can_receive(text) to authenticated;
grant execute on function public.room_topic_can_send(text) to authenticated;

drop policy if exists "bimyah room members receive" on realtime.messages;
create policy "bimyah room members receive"
  on realtime.messages for select to authenticated
  using (extension = 'broadcast' and public.room_topic_can_receive(realtime.topic()));

drop policy if exists "bimyah room members send" on realtime.messages;
create policy "bimyah room members send"
  on realtime.messages for insert to authenticated
  with check (extension = 'broadcast' and public.room_topic_can_send(realtime.topic()));

-- ===== Membership RPCs =====
create or replace function public.create_game_room(
  p_code text, p_host_seat text, p_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.game_rooms%rowtype;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  -- A live Discord polling room with this code would divert web
  -- joiners to the polling transport; treat the code as taken.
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
    if v_room.host_uid = auth.uid() then
      update public.game_rooms
        set updated_at = now(), expires_at = now() + interval '6 hours',
            host_seat_id = coalesce(p_host_seat, host_seat_id)
        where code = p_code;
    elsif v_room.updated_at < now() - interval '5 minutes' then
      -- Host heartbeat (touch_game_room every minute) has been silent:
      -- the room is abandoned, so a rehost with the cached state may
      -- take the code over instead of being locked out for 6 hours.
      delete from public.game_room_members where code = p_code;
      update public.game_rooms
        set host_uid = auth.uid(), host_seat_id = p_host_seat,
            created_at = now(), updated_at = now(),
            expires_at = now() + interval '6 hours'
        where code = p_code;
    else
      return jsonb_build_object('ok', false, 'reason', 'taken');
    end if;
  else
    insert into public.game_rooms (code, host_uid, host_seat_id)
    values (p_code, auth.uid(), p_host_seat);
  end if;
  insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
  values (p_code, auth.uid(), p_host_seat, 'host', p_token_hash)
  on conflict (code, auth_uid) do update
    set seat_id = excluded.seat_id, role = 'host',
        token_hash = excluded.token_hash, updated_at = now();
  return jsonb_build_object('ok', true, 'role', 'host', 'seat_id', p_host_seat);
end;
$$;

create or replace function public.join_game_room(
  p_code text, p_role text, p_seat_id text, p_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_member public.game_room_members%rowtype;
  v_count int;
begin
  if auth.uid() is null or p_code !~ '^[0-9]{4}$'
     or p_role not in ('pending','spectator') then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if not exists (
    select 1 from public.game_rooms
    where code = p_code and expires_at > now()
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_member from public.game_room_members
    where code = p_code and auth_uid = auth.uid() for update;
  if found then
    -- Reconnect: keep the bound seat/role, rotate the member token to
    -- the newest session. A spectator rejoining keeps spectator role
    -- even if the client asked for pending, and vice versa a seated
    -- player is never downgraded by a probe.
    update public.game_room_members
      set token_hash = p_token_hash, updated_at = now()
      where code = p_code and auth_uid = auth.uid();
    return jsonb_build_object('ok', true, 'role', v_member.role,
                              'seat_id', v_member.seat_id);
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
    return jsonb_build_object('ok', true, 'role', 'spectator', 'seat_id', p_seat_id);
  end if;
  select count(*) into v_count from public.game_room_members
    where code = p_code and role = 'pending';
  if v_count >= 40 then
    return jsonb_build_object('ok', false, 'reason', 'full');
  end if;
  insert into public.game_room_members (code, auth_uid, seat_id, role, token_hash)
  values (p_code, auth.uid(), null, 'pending', p_token_hash);
  return jsonb_build_object('ok', true, 'role', 'pending', 'seat_id', null);
end;
$$;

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
  if not exists (select 1 from public.game_rooms
                 where code = p_code and host_uid = auth.uid()) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  select auth_uid into v_uid from public.game_room_members
    where code = p_code and token_hash = p_token_hash;
  if v_uid is null then
    return jsonb_build_object('ok', false, 'reason', 'unknown_member');
  end if;
  -- One member per seat: reclaiming a seat unbinds its previous owner.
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

create or replace function public.lookup_room_member(
  p_code text, p_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  v_member public.game_room_members%rowtype;
begin
  if not exists (select 1 from public.game_rooms
                 where code = p_code and host_uid = auth.uid()) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  select * into v_member from public.game_room_members
    where code = p_code and token_hash = p_token_hash;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'unknown_member');
  end if;
  return jsonb_build_object('ok', true, 'role', v_member.role,
                            'seat_id', v_member.seat_id,
                            'account_id', v_member.account_id);
end;
$$;

create or replace function public.touch_game_room(p_code text)
returns boolean
language sql
security definer
set search_path = public
as $$
  update public.game_rooms
    set updated_at = now(), expires_at = now() + interval '6 hours'
    where code = p_code and host_uid = auth.uid()
  returning true;
$$;

create or replace function public.close_game_room(p_code text)
returns boolean
language sql
security definer
set search_path = public
as $$
  delete from public.game_rooms
    where code = p_code and host_uid = auth.uid()
  returning true;
$$;

create or replace function public.record_match_result(
  p_code text, p_match_number int, p_winner_seat text,
  p_champion_seat text, p_mode text, p_point_limit int,
  p_duration_ms int, p_seats jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.game_rooms
                 where code = p_code and host_uid = auth.uid()) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  if p_match_number < 1 or p_match_number > 10000
     or jsonb_typeof(p_seats) <> 'array'
     or jsonb_array_length(p_seats) < 1
     or jsonb_array_length(p_seats) > 8 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  insert into public.game_match_results
    (code, match_number, winner_seat, champion_seat, mode, point_limit,
     duration_ms, seats, recorded_by)
  values
    (p_code, p_match_number, p_winner_seat, p_champion_seat,
     coalesce(nullif(p_mode, ''), 'standard'), p_point_limit,
     p_duration_ms, p_seats, auth.uid())
  on conflict (code, match_number) do nothing;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.create_game_room(text,text,text) from public, anon;
revoke all on function public.join_game_room(text,text,text,text) from public, anon;
revoke all on function public.bind_game_seat(text,text,text,uuid) from public, anon;
revoke all on function public.lookup_room_member(text,text) from public, anon;
revoke all on function public.touch_game_room(text) from public, anon;
revoke all on function public.close_game_room(text) from public, anon;
revoke all on function public.record_match_result(text,int,text,text,text,int,int,jsonb) from public, anon;
grant execute on function public.create_game_room(text,text,text) to authenticated;
grant execute on function public.join_game_room(text,text,text,text) to authenticated;
grant execute on function public.bind_game_seat(text,text,text,uuid) to authenticated;
grant execute on function public.lookup_room_member(text,text) to authenticated;
grant execute on function public.touch_game_room(text) to authenticated;
grant execute on function public.close_game_room(text) to authenticated;
grant execute on function public.record_match_result(text,int,text,text,text,int,int,jsonb) to authenticated;

-- Discord polling rooms: per-seat bearer tokens (hash only) so the
-- polling API can redact state per seat and bind intents to a seat.
-- discord_games was created outside migrations; guard on existence.
do $$
begin
  if to_regclass('public.discord_games') is not null then
    alter table public.discord_games
      add column if not exists seat_tokens jsonb not null default '{}'::jsonb;
  end if;
end $$;

-- Anonymous room guests must not become members: no profile, no role.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
DECLARE
  base_name text;
  candidate text;
  suffix int := 0;
BEGIN
  if coalesce(NEW.is_anonymous, false) then
    return NEW;
  END IF;
  base_name := COALESCE(
    NULLIF(trim(NEW.raw_user_meta_data ->> 'display_name'), ''),
    NULLIF(trim(NEW.raw_user_meta_data ->> 'full_name'), ''),
    NULLIF(trim(NEW.raw_user_meta_data ->> 'name'), ''),
    split_part(NEW.email, '@', 1)
  );
  base_name := substring(base_name from 1 for 14);
  candidate := base_name;

  WHILE EXISTS (SELECT 1 FROM public.profiles WHERE lower(display_name) = lower(candidate)) LOOP
    suffix := suffix + 1;
    candidate := substring(base_name from 1 for 14 - length(suffix::text)) || suffix::text;
    IF suffix > 9999 THEN
      candidate := base_name || substr(NEW.id::text, 1, 4);
      EXIT;
    END IF;
  END LOOP;

  INSERT INTO public.profiles (id, display_name, avatar_url)
  VALUES (NEW.id, candidate, NEW.raw_user_meta_data ->> 'avatar_url')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.user_roles (user_id, role)
  VALUES (NEW.id, 'user')
  ON CONFLICT (user_id, role) DO NOTHING;

  RETURN NEW;
END;
$function$;

-- ===== Cleanup schedules =====
create or replace function public.cleanup_anonymous_users()
returns int
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_count int;
begin
  delete from auth.users
    where coalesce(is_anonymous, false)
      and created_at < now() - interval '7 days';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.cleanup_anonymous_users() from public, anon, authenticated;

create or replace function public.cleanup_expired_game_rooms()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  delete from public.game_rooms where expires_at <= now();
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.cleanup_expired_game_rooms() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job
      where jobname in ('bimyah-anon-cleanup', 'bimyah-room-cleanup');
    perform cron.schedule(
      'bimyah-anon-cleanup', '17 4 * * *',
      'select public.cleanup_anonymous_users()');
    perform cron.schedule(
      'bimyah-room-cleanup', '23 * * * *',
      'select public.cleanup_expired_game_rooms()');
  end if;
end $$;

-- Joiners poll their own membership to learn when the host has bound
-- their seat (addPlayer accepted or reclaim verified), then subscribe
-- to their per-seat state topic.
create or replace function public.my_room_membership(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  v_member public.game_room_members%rowtype;
begin
  select * into v_member from public.game_room_members
    where code = p_code and auth_uid = auth.uid();
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_member');
  end if;
  return jsonb_build_object('ok', true, 'role', v_member.role,
                            'seat_id', v_member.seat_id);
end;
$$;
revoke all on function public.my_room_membership(text) from public, anon;
grant execute on function public.my_room_membership(text) to authenticated;
