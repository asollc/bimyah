-- Security audit 2026-12-12, medium/low DATABASE/RPC/RLS cluster.
-- Findings: M8 (bulletins, code side), M10/M33/M34 (challenge and
-- tutorial reward races), M20/L42/L43 (push subscriptions), M21/M22/
-- L65/L106 (friendship consent and stale pending), M23 (lifetime
-- slots), M24/M25 (already fixed by 20261212010000, verified live:
-- EXECUTE is service_role only and both bodies carry the caller
-- guard; nothing repeated here), M28/L66/L109 (profile direct
-- writes), M40 (custom card slots), M41 (link code guessing),
-- L11 (bmart double charge), L24 (bulletin pre-marking), L28
-- (recruiter increments), L29 (avatar/card-back URL bounds),
-- L30/L31/L108 (card_backs slot accounting and direct writes),
-- L34/L64 (presence), L60/L61 (has_role / has_bimyah_plus probing),
-- L62/L107 (share_events bounds), L67 (bmart_purged_items columns),
-- L92/L104 (equipped ownership), L94 (public match host hijack),
-- L105 (payments.raw column grant).
-- Idempotent where feasible: policies and triggers are dropped and
-- recreated, constraints are added only when missing, functions use
-- CREATE OR REPLACE, grants/revokes can re-run safely.

-- ------------------------------------------------------------------
-- 1. M23 + M40: lifetime slots and custom card slots are service
--    role only, with an in-function guard as defense in depth.
--    Bodies are the live definitions plus the guard. Every caller
--    (bplus.functions, paypal-webhook, payments-webhook edge fn,
--    customCards.functions) already uses the service role.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_lifetime_slot()
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  reserved boolean := false;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  UPDATE public.bplus_config
  SET lifetime_sold = lifetime_sold + 1, updated_at = now()
  WHERE id = 1 AND lifetime_sold < lifetime_quota
  RETURNING true INTO reserved;

  RETURN COALESCE(reserved, false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.release_lifetime_slot()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  UPDATE public.bplus_config
  SET lifetime_sold = GREATEST(lifetime_sold - 1, 0), updated_at = now()
  WHERE id = 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.purchase_custom_card_slots(_user_id uuid, _quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _cost integer;
  _new_balance integer;
  _new_slots integer;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _quantity IS NULL OR _quantity < 1 OR _quantity > 50 THEN
    RAISE EXCEPTION 'Invalid slot quantity';
  END IF;
  _cost := 250 * _quantity;

  INSERT INTO public.wallets (user_id) VALUES (_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.wallets
    SET bimbucks = bimbucks - _cost,
        custom_slots_purchased = custom_slots_purchased + _quantity,
        updated_at = now()
    WHERE user_id = _user_id AND bimbucks >= _cost
    RETURNING bimbucks, custom_slots_purchased
    INTO _new_balance, _new_slots;

  IF _new_balance IS NULL THEN
    RAISE EXCEPTION 'Insufficient Bimbucks';
  END IF;

  RETURN jsonb_build_object(
    'bimbucks', _new_balance,
    'custom_slots_purchased', _new_slots
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.claim_lifetime_slot() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.release_lifetime_slot() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_custom_card_slots(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_lifetime_slot() TO service_role;
GRANT EXECUTE ON FUNCTION public.release_lifetime_slot() TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_custom_card_slots(uuid, integer) TO service_role;

-- ------------------------------------------------------------------
-- 2. L60 + L61: has_role / has_bimyah_plus answer only for the
--    caller themself, an admin, or the service role. RLS policies
--    call has_role(auth.uid(), 'admin'), which is the self case and
--    keeps working. The Discord bot calls has_bimyah_plus with the
--    service role key, which also keeps working.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role'
     AND _user_id IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
       WHERE user_id = auth.uid() AND role = 'admin'
     ) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _user_id AND role = _role
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.has_bimyah_plus(_user_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role'
     AND _user_id IS DISTINCT FROM auth.uid()
     AND NOT EXISTS (
       SELECT 1 FROM public.user_roles
       WHERE user_id = auth.uid() AND role = 'admin'
     ) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.subscriptions
    WHERE user_id = _user_id AND status = 'active'
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.has_bimyah_plus(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_bimyah_plus(uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 3. M21 + M22 + L65 + L106: friendship consent.
--    Insert must be pending and not a self request. The only update
--    a player can make is the addressee accepting a pending row,
--    and a trigger makes the party ids immutable and rejects every
--    other status transition. An unordered-pair unique index ends
--    concurrent mutual requests leaving a stale reverse pending
--    row; existing duplicate pairs (none live on 2026-12-12) are
--    collapsed first, keeping an accepted row over pending, then
--    the earliest.
-- ------------------------------------------------------------------
DELETE FROM public.friendships f
WHERE EXISTS (
  SELECT 1 FROM public.friendships g
  WHERE least(g.requester_id, g.addressee_id) = least(f.requester_id, f.addressee_id)
    AND greatest(g.requester_id, g.addressee_id) = greatest(f.requester_id, f.addressee_id)
    AND g.id <> f.id
    AND (
      (g.status = 'accepted' AND f.status <> 'accepted')
      OR ((g.status = 'accepted') = (f.status = 'accepted')
          AND (g.created_at, g.id) < (f.created_at, f.id))
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS friendships_unique_unordered_pair
  ON public.friendships (least(requester_id, addressee_id), greatest(requester_id, addressee_id));

DROP POLICY IF EXISTS "Users create friend requests" ON public.friendships;
CREATE POLICY "Users create friend requests" ON public.friendships
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = requester_id
    AND status = 'pending'
    AND addressee_id <> requester_id
  );

-- The broad either-party UPDATE policy from the original migration
-- is already gone live; drop it by its known names in case a replay
-- of the migration history recreates it, and keep only the narrow
-- addressee-accept policy.
DROP POLICY IF EXISTS "Users update own friendships" ON public.friendships;
DROP POLICY IF EXISTS "Addressee accepts pending request" ON public.friendships;
CREATE POLICY "Addressee accepts pending request" ON public.friendships
  FOR UPDATE TO authenticated
  USING (auth.uid() = addressee_id AND status = 'pending')
  WITH CHECK (auth.uid() = addressee_id AND status = 'accepted');

CREATE OR REPLACE FUNCTION public.guard_friendship_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), 'service_role') = 'service_role' THEN
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.requester_id IS DISTINCT FROM OLD.requester_id
     OR NEW.addressee_id IS DISTINCT FROM OLD.addressee_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Friendship parties are immutable';
  END IF;
  IF NOT (OLD.status = 'pending' AND NEW.status = 'accepted'
          AND auth.uid() = OLD.addressee_id) THEN
    RAISE EXCEPTION 'Only the addressee can accept a pending request';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_friendship_update ON public.friendships;
CREATE TRIGGER guard_friendship_update
  BEFORE UPDATE ON public.friendships
  FOR EACH ROW EXECUTE FUNCTION public.guard_friendship_update();

-- ------------------------------------------------------------------
-- 4. L24 (+ M8 defense in depth): bulletin reads/hides can only be
--    written for bulletins visible to the writer (broadcast, or
--    targeted at them, or admin). Select-own stays as is. The
--    server-function side of M8 is fixed in bulletins.functions.ts
--    (listMyBulletins and markAllBulletinsRead filter recipients;
--    mark/hide check visibility first).
-- ------------------------------------------------------------------
DROP POLICY IF EXISTS "Users manage own reads" ON public.bulletin_reads;
DROP POLICY IF EXISTS "Users can insert own bulletin reads" ON public.bulletin_reads;
DROP POLICY IF EXISTS "Users write visible bulletin reads" ON public.bulletin_reads;
CREATE POLICY "Users write visible bulletin reads" ON public.bulletin_reads
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.bulletins b
      WHERE b.id = bulletin_id
        AND (cardinality(b.recipient_user_ids) = 0
             OR auth.uid() = ANY (b.recipient_user_ids)
             OR public.has_role(auth.uid(), 'admin'))
    )
  );
DROP POLICY IF EXISTS "Users update visible bulletin reads" ON public.bulletin_reads;
CREATE POLICY "Users update visible bulletin reads" ON public.bulletin_reads
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.bulletins b
      WHERE b.id = bulletin_id
        AND (cardinality(b.recipient_user_ids) = 0
             OR auth.uid() = ANY (b.recipient_user_ids)
             OR public.has_role(auth.uid(), 'admin'))
    )
  );
DROP POLICY IF EXISTS "Users delete own bulletin reads" ON public.bulletin_reads;
CREATE POLICY "Users delete own bulletin reads" ON public.bulletin_reads
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users manage own hides" ON public.bulletin_hides;
DROP POLICY IF EXISTS "Users can insert own bulletin hides" ON public.bulletin_hides;
DROP POLICY IF EXISTS "Users write visible bulletin hides" ON public.bulletin_hides;
CREATE POLICY "Users write visible bulletin hides" ON public.bulletin_hides
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.bulletins b
      WHERE b.id = bulletin_id
        AND (cardinality(b.recipient_user_ids) = 0
             OR auth.uid() = ANY (b.recipient_user_ids)
             OR public.has_role(auth.uid(), 'admin'))
    )
  );
DROP POLICY IF EXISTS "Users update visible bulletin hides" ON public.bulletin_hides;
CREATE POLICY "Users update visible bulletin hides" ON public.bulletin_hides
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.bulletins b
      WHERE b.id = bulletin_id
        AND (cardinality(b.recipient_user_ids) = 0
             OR auth.uid() = ANY (b.recipient_user_ids)
             OR public.has_role(auth.uid(), 'admin'))
    )
  );
DROP POLICY IF EXISTS "Users delete own bulletin hides" ON public.bulletin_hides;
CREATE POLICY "Users delete own bulletin hides" ON public.bulletin_hides
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ------------------------------------------------------------------
-- 5. M10 + M33 + M34 + L28: atomic challenge claims. Each RPC
--    locks the user_challenges row, applies the progress change,
--    and credits the wallet in the same transaction only when this
--    call makes the not-completed to completed transition, so
--    parallel reports cannot mint the reward twice. Service role
--    only; challenges.functions.ts is the caller.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_challenge_progress(
  _user_id uuid, _challenge_id text, _increment integer,
  _target integer, _reward integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _row public.user_challenges%rowtype;
  _completed_now boolean := false;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _increment IS NULL OR _increment < 0 OR _target IS NULL OR _target < 1
     OR _reward IS NULL OR _reward < 0 THEN
    RAISE EXCEPTION 'Invalid challenge claim';
  END IF;

  INSERT INTO public.user_challenges (user_id, challenge_id, progress)
  VALUES (_user_id, _challenge_id, 0)
  ON CONFLICT (user_id, challenge_id) DO NOTHING;

  SELECT * INTO _row FROM public.user_challenges
  WHERE user_id = _user_id AND challenge_id = _challenge_id
  FOR UPDATE;

  _row.progress := _row.progress + _increment;
  IF _row.completed_at IS NULL AND _row.progress >= _target THEN
    _row.completed_at := now();
    _row.awarded := true;
    _completed_now := true;
  END IF;

  UPDATE public.user_challenges
  SET progress = _row.progress,
      completed_at = _row.completed_at,
      awarded = _row.awarded,
      updated_at = now()
  WHERE user_id = _user_id AND challenge_id = _challenge_id;

  IF _completed_now AND _reward > 0 THEN
    INSERT INTO public.wallets (user_id, bimbits)
    VALUES (_user_id, _reward)
    ON CONFLICT (user_id) DO UPDATE
      SET bimbits = public.wallets.bimbits + _reward, updated_at = now();
  END IF;

  RETURN jsonb_build_object(
    'progress', _row.progress,
    'completed_now', _completed_now,
    'completed_at', _row.completed_at);
END;
$function$;

-- One-time completions with no metric: complete-tutorial and
-- first-match (which also records its seat count).
CREATE OR REPLACE FUNCTION public.claim_one_time_challenge(
  _user_id uuid, _challenge_id text, _reward integer,
  _seats integer DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _row public.user_challenges%rowtype;
  _completed_now boolean := false;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _reward IS NULL OR _reward < 0 THEN
    RAISE EXCEPTION 'Invalid challenge claim';
  END IF;

  INSERT INTO public.user_challenges (user_id, challenge_id, progress, seats)
  VALUES (_user_id, _challenge_id, 0, _seats)
  ON CONFLICT (user_id, challenge_id) DO NOTHING;

  SELECT * INTO _row FROM public.user_challenges
  WHERE user_id = _user_id AND challenge_id = _challenge_id
  FOR UPDATE;

  IF _row.completed_at IS NULL THEN
    _completed_now := true;
    UPDATE public.user_challenges
    SET progress = GREATEST(progress, 1),
        completed_at = now(),
        awarded = true,
        seats = COALESCE(_seats, seats),
        updated_at = now()
    WHERE user_id = _user_id AND challenge_id = _challenge_id;

    IF _reward > 0 THEN
      INSERT INTO public.wallets (user_id, bimbits)
      VALUES (_user_id, _reward)
      ON CONFLICT (user_id) DO UPDATE
        SET bimbits = public.wallets.bimbits + _reward, updated_at = now();
    END IF;
  END IF;

  RETURN jsonb_build_object('completed_now', _completed_now);
END;
$function$;

-- L28: recruiter level is a single atomic increment, so concurrent
-- activations cannot lose a level to read-modify-write.
CREATE OR REPLACE FUNCTION public.increment_recruiter_progress(_user_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _progress integer;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  INSERT INTO public.user_challenges (user_id, challenge_id, progress, completed_at, awarded)
  VALUES (_user_id, 'recruiter', 1, NULL, false)
  ON CONFLICT (user_id, challenge_id) DO UPDATE
    SET progress = public.user_challenges.progress + 1,
        updated_at = now()
  RETURNING progress INTO _progress;
  RETURN _progress;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.claim_challenge_progress(uuid, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.claim_one_time_challenge(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.increment_recruiter_progress(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_challenge_progress(uuid, text, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_one_time_challenge(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_recruiter_progress(uuid) TO service_role;

-- ------------------------------------------------------------------
-- 6. M20 + L42 + L43: push subscriptions. Endpoint must be https
--    on a known push service host, fields are length bounded, a
--    user holds at most 10 rows (oldest pruned on insert), and an
--    endpoint cannot be reassigned to another account unless the
--    stored keys are presented unchanged (the same-browser account
--    switch case). Direct PostgREST writes hit the same rules as
--    the service-role sync path.
-- ------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_subscriptions_endpoint_host_check') THEN
    ALTER TABLE public.push_subscriptions ADD CONSTRAINT push_subscriptions_endpoint_host_check
      CHECK (
        length(endpoint) <= 1000
        AND endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|web\.push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)(:[0-9]+)?(/|$)'
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_subscriptions_keys_check') THEN
    ALTER TABLE public.push_subscriptions ADD CONSTRAINT push_subscriptions_keys_check
      CHECK (
        length(p256dh) BETWEEN 1 AND 500
        AND length(auth) BETWEEN 1 AND 500
        AND (user_agent IS NULL OR length(user_agent) <= 300)
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.guard_push_subscription()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       AND (NEW.p256dh IS DISTINCT FROM OLD.p256dh
            OR NEW.auth IS DISTINCT FROM OLD.auth) THEN
      RAISE EXCEPTION 'Push endpoint belongs to another account';
    END IF;
    RETURN NEW;
  END IF;
  -- INSERT: cap rows per user, pruning the oldest. The advisory
  -- lock serializes concurrent syncs for one user. An upsert of an
  -- endpoint that already exists does not grow the count.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.push_subscriptions WHERE endpoint = NEW.endpoint) THEN
    DELETE FROM public.push_subscriptions
    WHERE id IN (
      SELECT id FROM public.push_subscriptions
      WHERE user_id = NEW.user_id
      ORDER BY created_at DESC, id DESC
      OFFSET 9
    );
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_push_subscription ON public.push_subscriptions;
CREATE TRIGGER guard_push_subscription
  BEFORE INSERT OR UPDATE ON public.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.guard_push_subscription();

-- ------------------------------------------------------------------
-- 7. L62 + L107: share_events field bounds. method already has a
--    check constraint live; source gets the same bounds the server
--    schema enforces. Rate limiting the anonymous insert itself
--    needs the edge or handler and is not done here.
-- ------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'share_events_source_check') THEN
    ALTER TABLE public.share_events ADD CONSTRAINT share_events_source_check
      CHECK (source ~ '^[A-Za-z0-9_-]{1,64}$');
  END IF;
END $$;

-- ------------------------------------------------------------------
-- 8. L34 + L64: presence. last_seen_at is clamped to now() so a
--    future timestamp cannot keep a player online forever, and
--    presence is readable only by the owner and players with a
--    friendship row (pending or accepted) with them, which covers
--    listFriends and listPendingRequests.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.clamp_presence()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  NEW.last_seen_at := LEAST(COALESCE(NEW.last_seen_at, now()), now());
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS clamp_presence ON public.user_presence;
CREATE TRIGGER clamp_presence
  BEFORE INSERT OR UPDATE ON public.user_presence
  FOR EACH ROW EXECUTE FUNCTION public.clamp_presence();

DROP POLICY IF EXISTS "Presence viewable by authenticated" ON public.user_presence;
DROP POLICY IF EXISTS "Presence viewable by friends" ON public.user_presence;
CREATE POLICY "Presence viewable by friends" ON public.user_presence
  FOR SELECT TO authenticated
  USING (
    auth.uid() = user_id
    OR EXISTS (
      SELECT 1 FROM public.friendships f
      WHERE (f.requester_id = auth.uid() AND f.addressee_id = user_id)
         OR (f.addressee_id = auth.uid() AND f.requester_id = user_id)
    )
  );

-- ------------------------------------------------------------------
-- 9. L30 + L31 + L108 (+ L29 card-back half): card_backs writes go
--    through server functions only. Direct authenticated
--    insert/update/delete policies and grants are removed (admins
--    keep full access, which also makes adminSetCardBack work for
--    other users; it silently failed RLS before). Slot accounting
--    moves into one RPC that locks per user, so concurrent adds
--    cannot exceed purchased plus the B+ free slot.
-- ------------------------------------------------------------------
DROP POLICY IF EXISTS "Users insert own card backs" ON public.card_backs;
DROP POLICY IF EXISTS "Users update own card backs" ON public.card_backs;
DROP POLICY IF EXISTS "Users delete own card backs" ON public.card_backs;
DROP POLICY IF EXISTS "Admins manage card backs" ON public.card_backs;
CREATE POLICY "Admins manage card backs" ON public.card_backs
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
REVOKE INSERT, UPDATE, DELETE ON public.card_backs FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'card_backs_image_url_check') THEN
    ALTER TABLE public.card_backs ADD CONSTRAINT card_backs_image_url_check
      CHECK (length(image_url) <= 2048 AND image_url LIKE 'https://%');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.add_custom_card_back(
  _user_id uuid, _image_url text, _activate boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _purchased integer := 0;
  _free integer := 0;
  _filled integer := 0;
  _id uuid;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _image_url IS NULL OR length(_image_url) > 2048
     OR _image_url NOT LIKE 'https://%' THEN
    RAISE EXCEPTION 'Invalid card back image';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(_user_id::text, 1));

  SELECT COALESCE(custom_slots_purchased, 0) INTO _purchased
  FROM public.wallets WHERE user_id = _user_id;
  IF EXISTS (SELECT 1 FROM public.subscriptions
             WHERE user_id = _user_id AND status = 'active') THEN
    _free := 1;
  END IF;
  SELECT count(*) INTO _filled FROM public.card_backs WHERE user_id = _user_id;
  IF _filled >= _purchased + _free THEN
    RAISE EXCEPTION 'No empty unlocked slot available. Purchase a slot first.';
  END IF;

  IF _activate THEN
    UPDATE public.card_backs SET is_active = false
    WHERE user_id = _user_id AND is_active;
  END IF;
  INSERT INTO public.card_backs (user_id, image_url, is_active)
  VALUES (_user_id, _image_url, _activate)
  RETURNING id INTO _id;

  RETURN jsonb_build_object('id', _id);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.add_custom_card_back(uuid, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_custom_card_back(uuid, text, boolean) TO service_role;

-- ------------------------------------------------------------------
-- 10. L92 + L104: equipped cosmetics must be owned. Only columns
--     that change are validated, so pre-existing rows (including
--     admin test equips) keep working until that slot is changed.
--     '__random__' and NULL are always allowed. Slot 2 badges and
--     emblems additionally require the purchased slot.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_user_equipped()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _pair record;
  _old text;
  _new text;
BEGIN
  FOR _pair IN
    SELECT * FROM (VALUES
      ('title_id', 'title'), ('badge_id', 'badge'),
      ('badge_id_2', 'badge'), ('emblem_id', 'emblem'),
      ('emblem_id_2', 'emblem'), ('victory_id', 'victory'),
      ('background_id', 'background'), ('tabletop_id', 'tabletop'),
      ('table_art_id', 'table_art'), ('card_back_id', 'card_back')
    ) AS v(col, kind)
  LOOP
    _new := to_jsonb(NEW) ->> _pair.col;
    _old := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ->> _pair.col END;
    IF _new IS NULL OR _new = '__random__' OR _new IS NOT DISTINCT FROM _old THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.user_inventory
      WHERE user_id = NEW.user_id AND kind::text = _pair.kind AND item_id = _new
    ) THEN
      RAISE EXCEPTION 'You do not own that item';
    END IF;
  END LOOP;

  IF NEW.badge_id_2 IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.badge_id_2 IS DISTINCT FROM OLD.badge_id_2)
     AND NOT EXISTS (SELECT 1 FROM public.wallets
                     WHERE user_id = NEW.user_id AND badge_slots_purchased >= 1) THEN
    RAISE EXCEPTION 'Second badge slot is not unlocked';
  END IF;
  IF NEW.emblem_id_2 IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.emblem_id_2 IS DISTINCT FROM OLD.emblem_id_2)
     AND NOT EXISTS (SELECT 1 FROM public.wallets
                     WHERE user_id = NEW.user_id AND emblem_slots_purchased >= 1) THEN
    RAISE EXCEPTION 'Second emblem slot is not unlocked';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_user_equipped ON public.user_equipped;
CREATE TRIGGER guard_user_equipped
  BEFORE INSERT OR UPDATE ON public.user_equipped
  FOR EACH ROW EXECUTE FUNCTION public.guard_user_equipped();

-- ------------------------------------------------------------------
-- 11. M28 + L29 + L66 + L109: profile direct writes. Constraints
--     bound bio, link_in_bio (Creator Shout host only), avatar URL,
--     and public_hidden_sections (at most the ten known keys). A
--     trigger enforces the B+ avatar gate on direct updates;
--     service role and admins bypass it, and clearing the avatar
--     is always allowed.
-- ------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_bio_check') THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_bio_check
      CHECK (bio IS NULL OR length(bio) <= 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_link_in_bio_check') THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_link_in_bio_check
      CHECK (
        link_in_bio IS NULL
        OR link_in_bio ~ '^https?://([a-z0-9-]+\.)*creatorshout\.link([/?#]|$)'
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_avatar_url_check') THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_avatar_url_check
      CHECK (
        avatar_url IS NULL
        OR (length(avatar_url) <= 2048 AND avatar_url LIKE 'https://%')
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_hidden_sections_check') THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_hidden_sections_check
      CHECK (
        public_hidden_sections IS NULL
        OR (
          cardinality(public_hidden_sections) <= 10
          AND public_hidden_sections <@ ARRAY[
            'equipped', 'titles', 'badges', 'stickers', 'victory',
            'backgrounds', 'tabletops', 'tableart', 'cardbacks',
            'challenges']::text[]
        )
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.guard_profile_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(auth.role(), 'service_role') = 'service_role'
     OR public.has_role(auth.uid(), 'admin') THEN
    RETURN NEW;
  END IF;
  IF NEW.avatar_url IS DISTINCT FROM OLD.avatar_url
     AND NEW.avatar_url IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.subscriptions
                     WHERE user_id = NEW.id AND status = 'active') THEN
    RAISE EXCEPTION 'Bimyah!+ is required to set a custom avatar.';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_profile_update ON public.profiles;
CREATE TRIGGER guard_profile_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_update();

-- ------------------------------------------------------------------
-- 12. L67 + L105: column-level SELECT. payments.raw and
--     bmart_purged_items.purged_by/purged_at are no longer readable
--     through table-level grants. RLS policies still apply on top.
--     Service role is unaffected.
-- ------------------------------------------------------------------
REVOKE SELECT ON public.payments FROM anon, authenticated;
GRANT SELECT (id, user_id, subscription_id, amount_cents, currency, plan,
              status, paypal_order_id, paypal_capture_id,
              paypal_subscription_id, created_at, stripe_session_id,
              stripe_payment_intent_id, environment)
  ON public.payments TO authenticated;

REVOKE SELECT ON public.bmart_purged_items FROM anon, authenticated;
GRANT SELECT (id) ON public.bmart_purged_items TO anon, authenticated;

-- ------------------------------------------------------------------
-- 13. M41: link code guessing throttle for both redeem RPCs. Ten
--     failed attempts per account per kind in ten minutes locks
--     further attempts until the window slides. Bodies are the live
--     definitions plus the attempt log; return shapes unchanged,
--     with one new error value 'too_many_attempts'.
-- ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.link_code_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discord', 'yapin')),
  attempted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS link_code_attempts_lookup
  ON public.link_code_attempts (user_id, kind, attempted_at DESC);
ALTER TABLE public.link_code_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.link_code_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.link_code_attempts TO service_role;

CREATE OR REPLACE FUNCTION public.redeem_discord_link(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_code public.discord_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if (select count(*) from public.link_code_attempts
      where user_id = v_uid and kind = 'discord'
        and attempted_at > now() - interval '10 minutes') >= 10 then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.discord_link_codes
    where code = upper(trim(p_code))
    for update;
  if not found then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'discord');
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'discord');
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'discord');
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
$function$;

CREATE OR REPLACE FUNCTION public.redeem_yapin_link(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_code public.yapin_link_codes%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_signed_in');
  end if;
  if (select count(*) from public.link_code_attempts
      where user_id = v_uid and kind = 'yapin'
        and attempted_at > now() - interval '10 minutes') >= 10 then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;
  select * into v_code
    from public.yapin_link_codes
    where code = upper(trim(p_code))
    for update;
  if not found then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'yapin');
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;
  if v_code.redeemed_at is not null then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'yapin');
    return jsonb_build_object('ok', false, 'error', 'code_used');
  end if;
  if v_code.expires_at < now() then
    insert into public.link_code_attempts (user_id, kind) values (v_uid, 'yapin');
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
$function$;

REVOKE EXECUTE ON FUNCTION public.redeem_discord_link(text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.redeem_yapin_link(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_discord_link(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.redeem_yapin_link(text) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 14. L94: a live public listing cannot be hijacked by upserting
--     the same game_id under a different host. A listing idle past
--     the 5 minute liveness window may be taken over, matching the
--     zombie sweep. L38 (removePublicMatch host check) is fixed in
--     publicMatches.functions.ts.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_public_match_host()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.host_id IS NOT NULL
     AND NEW.host_id IS DISTINCT FROM OLD.host_id
     AND OLD.last_activity_at > now() - interval '5 minutes' THEN
    RAISE EXCEPTION 'That room code is already listed by another host';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_public_match_host ON public.public_matches;
CREATE TRIGGER guard_public_match_host
  BEFORE UPDATE ON public.public_matches
  FOR EACH ROW EXECUTE FUNCTION public.guard_public_match_host();

-- ------------------------------------------------------------------
-- 15. L11: purchase_bmart_item takes a per user+item advisory lock
--     before the ownership check, so a double click serializes and
--     the second call gets the clean already-owned error instead
--     of racing to the inventory unique constraint. Body is the
--     20261212010000 definition plus the lock.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.purchase_bmart_item(_user_id uuid, _item_id text, _item_name text, _currency text, _price integer, _kind inventory_kind)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _new_bimbucks integer;
  _new_bimbits integer;
  _prod record;
  _expected_price integer;
  _resolved_kind inventory_kind;
  _resolved_name text;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role'
     AND _user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _price < 0 THEN RAISE EXCEPTION 'Invalid price'; END IF;
  IF _currency NOT IN ('bimbucks','bimbits') THEN RAISE EXCEPTION 'Invalid currency'; END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(_user_id::text || ':' || _item_id, 2));

  SELECT name, price, alt_price, currency, kind, category, hidden
    INTO _prod
    FROM public.bmart_products
    WHERE id = _item_id;
  IF NOT FOUND OR _prod.hidden THEN
    RAISE EXCEPTION 'That item is no longer available in Bmart.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.bmart_purged_items WHERE id = _item_id) THEN
    RAISE EXCEPTION 'That item is no longer available in Bmart.';
  END IF;

  _expected_price := CASE WHEN _currency = _prod.currency THEN _prod.price ELSE _prod.alt_price END;
  IF _expected_price IS NULL OR _price IS DISTINCT FROM _expected_price THEN
    RAISE EXCEPTION 'Invalid price';
  END IF;

  _resolved_kind := COALESCE(_prod.kind, (CASE _prod.category
    WHEN 'tabletops' THEN 'tabletop'
    WHEN 'cards' THEN 'card_back'
    WHEN 'backgrounds' THEN 'background'
    WHEN 'titles' THEN 'title'
    WHEN 'victory' THEN 'victory'
    WHEN 'badges' THEN 'badge'
    WHEN 'emblems' THEN 'emblem'
    ELSE NULL
  END)::inventory_kind);
  IF _resolved_kind IS NULL THEN
    RAISE EXCEPTION 'That item cannot be bought';
  END IF;
  _resolved_name := COALESCE(NULLIF(btrim(_prod.name), ''), _item_id);

  IF EXISTS (
    SELECT 1 FROM public.user_inventory
    WHERE user_id = _user_id AND kind = _resolved_kind AND item_id = _item_id
  ) THEN
    RAISE EXCEPTION 'You already own this item';
  END IF;

  INSERT INTO public.wallets (user_id) VALUES (_user_id)
  ON CONFLICT (user_id) DO NOTHING;

  IF _currency = 'bimbucks' THEN
    UPDATE public.wallets
      SET bimbucks = bimbucks - _expected_price, updated_at = now()
      WHERE user_id = _user_id AND bimbucks >= _expected_price
      RETURNING bimbucks, bimbits INTO _new_bimbucks, _new_bimbits;
  ELSE
    UPDATE public.wallets
      SET bimbits = bimbits - _expected_price, updated_at = now()
      WHERE user_id = _user_id AND bimbits >= _expected_price
      RETURNING bimbucks, bimbits INTO _new_bimbucks, _new_bimbits;
  END IF;

  IF _new_bimbucks IS NULL THEN
    RAISE EXCEPTION 'Insufficient %', _currency;
  END IF;

  INSERT INTO public.user_inventory (user_id, kind, item_id, source)
  VALUES (_user_id, _resolved_kind, _item_id, 'purchase');

  INSERT INTO public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  VALUES (_user_id, _item_id, _resolved_name, _currency, _expected_price, _resolved_kind);

  RETURN jsonb_build_object('bimbucks', _new_bimbucks, 'bimbits', _new_bimbits);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) TO service_role;

-- ------------------------------------------------------------------
-- Verification queries (run after applying; all should hold):
--   select proname, proacl from pg_proc p join pg_namespace n
--     on n.oid = p.pronamespace where n.nspname = 'public' and
--     proname in ('claim_lifetime_slot', 'release_lifetime_slot',
--       'purchase_custom_card_slots', 'claim_challenge_progress',
--       'claim_one_time_challenge', 'increment_recruiter_progress',
--       'add_custom_card_back');
--     -- acl contains service_role only, no authenticated/anon/PUBLIC
--   select policyname, cmd, with_check from pg_policies
--     where schemaname = 'public' and tablename = 'friendships';
--     -- insert requires status pending; update is addressee accept
--   select indexname from pg_indexes where schemaname = 'public'
--     and indexname = 'friendships_unique_unordered_pair';
--   select conname from pg_constraint where conname like '%_check'
--     and conrelid in ('public.push_subscriptions'::regclass,
--       'public.share_events'::regclass, 'public.profiles'::regclass,
--       'public.card_backs'::regclass);
--   select grantee, privilege_type, column_name
--     from information_schema.column_privileges
--     where table_schema = 'public' and table_name = 'payments'
--       and grantee in ('anon', 'authenticated');
--     -- no row for column_name = 'raw'
--   -- As an authenticated non-admin: inserting a friendship with
--   -- status accepted fails; claim_lifetime_slot RPC is denied;
--   -- has_role(other_user, 'admin') returns false; a push endpoint
--   -- on a non-push host is rejected; bulletin_reads insert for a
--   -- bulletin targeted at someone else is rejected.
-- ------------------------------------------------------------------
