CREATE TABLE public.share_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid,
  method text NOT NULL CHECK (method IN ('web_share','clipboard')),
  source text NOT NULL DEFAULT 'home',
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX share_events_created_at_idx ON public.share_events (created_at DESC);
CREATE INDEX share_events_user_id_idx ON public.share_events (user_id);

ALTER TABLE public.share_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can record share events"
  ON public.share_events
  FOR INSERT
  TO public
  WITH CHECK (user_id IS NULL OR auth.uid() = user_id);

CREATE POLICY "Admins can view share events"
  ON public.share_events
  FOR SELECT
  TO public
  USING (public.has_role(auth.uid(), 'admin'));

-- ------------------------------------------------------------------
-- Re-run guard appended 2026-12-18 (security audit batch A-sql-wallet).
-- The statements above are applied history; do not re-run this file
-- standalone without this guard. Superseded in fresh-setup order by
-- 20261212010000/20261212030000 and 20261218000000.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'share_events_source_check') then
    alter table public.share_events add constraint share_events_source_check
      check (source ~ '^[A-Za-z0-9_-]{1,64}$') not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'share_events_method_check') then
    alter table public.share_events add constraint share_events_method_check
      check (method = any (array['web_share','clipboard','referral'])) not valid;
  end if;
end $$;
-- Rate/volume bound: 20261218000000 guard_share_event_insert trigger.
