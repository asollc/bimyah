-- Bimyah security audit 2026-12-25, game group, finding 19:
-- claimed accountId was trusted for seat binding and match-result
-- rewards. The room transport identity is an anonymous auth.uid(),
-- so a joiner could name any account id in addPlayer/identifyPlayer
-- and have wins, losses, and challenge progress recorded against it.
--
-- Fix: the seat owner stamps their account onto their member row by
-- calling claim_seat_account with their real account session.
-- auth.uid() is the proof of account ownership; the member token
-- hash (known only to the seat owner and the host) links that proof
-- to the seat. The host then records match results using
-- host_seat_accounts, the server-verified seat accounts, instead of
-- the claimed ids in game state. bind_game_seat callers now pass a
-- null account id; the claim is the only writer of account_id for
-- player seats.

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
  return jsonb_build_object('ok', true, 'seat_id', p_seat_id,
                            'account_id', v_uid);
end;
$$;

-- Host-only: the verified account id for each bound seat in the
-- room, as a seat_id -> account_id object (null account ids are
-- omitted). The host records match results from this, never from
-- client-claimed ids in game state.
create or replace function public.host_seat_accounts(
  p_code text
) returns jsonb
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  v_seats jsonb;
begin
  if p_code is null or not exists (
       select 1 from public.game_rooms
       where code = p_code and host_uid = auth.uid()
         and expires_at > now()) then
    return jsonb_build_object('ok', false, 'reason', 'not_host');
  end if;
  select coalesce(jsonb_object_agg(seat_id, account_id), '{}'::jsonb)
    into v_seats
    from public.game_room_members
    where code = p_code and seat_id is not null
      and account_id is not null
      and role in ('player', 'host');
  return jsonb_build_object('ok', true, 'seats', v_seats);
end;
$$;

revoke all on function public.claim_seat_account(text, text, text)
  from public, anon;
revoke all on function public.host_seat_accounts(text)
  from public, anon;
grant execute on function public.claim_seat_account(text, text, text)
  to authenticated;
grant execute on function public.host_seat_accounts(text)
  to authenticated;
