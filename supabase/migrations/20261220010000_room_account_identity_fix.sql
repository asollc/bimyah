-- Room identity fix (Ronya bug report 2026-12-20): public lobbies
-- never showed web-hosted matches and signed-in joiners were seated
-- on the host screen but bounced with "Game is full" on their own.
--
-- Root cause: room transport identity is always an anonymous
-- auth.uid() (roomClient.ts), never the player's account id. Two
-- checks from the 2026-12-18 audit compared account ids against that
-- anonymous uid, so they failed for every signed-in player:
--   1. bind_game_seat rejected the seat bind with account_mismatch,
--      leaving the joiner pending forever: no private seat copy and
--      every seated-player intent refused.
--   2. record_match_result rejected the host seat the same way, so
--      signed-in hosts recorded no results.
-- The account id is host-supplied either way (the host writes both
-- the seat record and this bind), so the equality check proved
-- nothing; the member-token lookup below is the real binding proof.
-- account_id is still stored for result cross-checks.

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
  -- No p_account_id vs v_uid equality check: v_uid is the anonymous
  -- room identity, p_account_id is the player's real account. They
  -- differ for every signed-in player by design (2026-12-20 fix).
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
      -- Host seat: no account-vs-host_uid equality check. host_uid is
      -- the anonymous room identity; the host's account id differs by
      -- design for signed-in hosts (2026-12-20 fix).
      null;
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
