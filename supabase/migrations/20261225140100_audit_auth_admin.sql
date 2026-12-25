-- Security audit 2026-12-25, auth/admin group.
-- Findings #7 (server-only admin grant attribution), #24/#25
-- (retained financial / activation records survive account
-- deletion), #90/#154/#155 (orphan rows recreated during deletion).
-- Code dual-reads legacy user_metadata attribution and tolerates
-- this migration not being applied yet; apply before or with the
-- code deploy for the full fix.

-- #7: grant attribution in a server-only table. Auth user_metadata
-- is editable by the account holder, so a derived admin could
-- delete their admin_granted_by tag and survive demotion.
create table if not exists public.admin_grant_attribution (
  user_id uuid primary key,
  granted_by uuid,
  created_by uuid,
  updated_at timestamptz not null default now()
);
alter table public.admin_grant_attribution enable row level security;
revoke all on public.admin_grant_attribution from public, anon, authenticated;
grant all on public.admin_grant_attribution to service_role;

-- Backfill from existing metadata tags (uuid-shaped values only).
insert into public.admin_grant_attribution (user_id, granted_by, created_by)
select
  id,
  case
    when raw_user_meta_data ->> 'admin_granted_by' ~
      '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    then (raw_user_meta_data ->> 'admin_granted_by')::uuid
  end,
  case
    when raw_user_meta_data ->> 'admin_created_by' ~
      '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    then (raw_user_meta_data ->> 'admin_created_by')::uuid
  end
from auth.users
where raw_user_meta_data ? 'admin_granted_by'
   or raw_user_meta_data ? 'admin_created_by'
on conflict (user_id) do nothing;

-- #25: the recruit activation tombstone keeps the referred user
-- (once-per-recruit payout) with the sponsor nulled on deletion.
alter table public.recruit_activations
  alter column referrer_id drop not null;

-- #24: bimbuck_transfers rows are retained (anonymized) after
-- account deletion so a refund/chargeback clawback can still find
-- transfer recipients. The auth.users FK cascade deleted them.
do $$
declare
  con record;
begin
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.bimbuck_transfers'::regclass
      and contype = 'f'
      and confrelid = 'auth.users'::regclass
  loop
    execute format(
      'alter table public.bimbuck_transfers drop constraint %I', con.conname
    );
  end loop;
end $$;

-- #90/#154/#155: rows recreated by concurrent writes during
-- account deletion must not outlive the auth user. Clean existing
-- orphans, then add FK cascades. A credit/transfer to a deleted
-- account now fails on the wallet FK instead of debiting the
-- sender into an inaccessible wallet.
delete from public.friendships f
where not exists (select 1 from auth.users u where u.id = f.requester_id)
   or not exists (select 1 from auth.users u where u.id = f.addressee_id);
delete from public.user_presence t
where not exists (select 1 from auth.users u where u.id = t.user_id);
delete from public.push_subscriptions t
where not exists (select 1 from auth.users u where u.id = t.user_id);
delete from public.wallets t
where not exists (select 1 from auth.users u where u.id = t.user_id);
delete from public.user_inventory t
where not exists (select 1 from auth.users u where u.id = t.user_id);
delete from public.user_equipped t
where not exists (select 1 from auth.users u where u.id = t.user_id);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'friendships_requester_id_auth_fk'
  ) then
    alter table public.friendships
      add constraint friendships_requester_id_auth_fk
      foreign key (requester_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'friendships_addressee_id_auth_fk'
  ) then
    alter table public.friendships
      add constraint friendships_addressee_id_auth_fk
      foreign key (addressee_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'user_presence_user_id_auth_fk'
  ) then
    alter table public.user_presence
      add constraint user_presence_user_id_auth_fk
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'push_subscriptions_user_id_auth_fk'
  ) then
    alter table public.push_subscriptions
      add constraint push_subscriptions_user_id_auth_fk
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'wallets_user_id_auth_fk'
  ) then
    alter table public.wallets
      add constraint wallets_user_id_auth_fk
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'user_inventory_user_id_auth_fk'
  ) then
    alter table public.user_inventory
      add constraint user_inventory_user_id_auth_fk
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'user_equipped_user_id_auth_fk'
  ) then
    alter table public.user_equipped
      add constraint user_equipped_user_id_auth_fk
      foreign key (user_id) references auth.users (id) on delete cascade;
  end if;
end $$;
