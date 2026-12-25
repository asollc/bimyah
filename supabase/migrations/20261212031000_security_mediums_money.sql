-- Security audit 2026-12-12, medium/low money and entitlements cluster.
-- Apply AFTER 20261212030000_security_mediums_db.sql: section 2 below
-- redefines has_bimyah_plus with that migration's caller check plus the
-- period-end rule, and must be the last definition to land.

-- ------------------------------------------------------------------
-- 1. M39: revocation tombstone. Admin revoke and refund/chargeback
--    revocation stamp revoked_at; the Stripe subscription upsert
--    refuses to reactivate a row that carries it, so a later
--    customer.subscription.updated cannot resurrect revoked B+.
-- ------------------------------------------------------------------
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

COMMENT ON COLUMN public.subscriptions.revoked_at IS
  'Set when B+ is revoked locally (admin revoke, refund, chargeback). Webhook upserts must not reactivate a row with revoked_at set.';

-- ------------------------------------------------------------------
-- 2. M7/M36 + L61: has_bimyah_plus enforces the paid period and only
--    answers for the caller themself, an admin, or the service role
--    (caller check carried over from the DB cluster migration).
--    Lifetime rows never expire and a null current_period_end means no
--    expiry was recorded (admin comps, lifetime grants), so both keep
--    counting. Environment is deliberately not filtered: legit rows
--    carry the 'sandbox' column default, and sandbox grants are
--    stopped at checkout/webhook time where the environment is pinned
--    server-side.
-- ------------------------------------------------------------------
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
    WHERE user_id = _user_id
      AND status = 'active'
      AND (
        plan = 'lifetime'
        OR current_period_end IS NULL
        OR current_period_end > now()
      )
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.has_bimyah_plus(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_bimyah_plus(uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 3. L102: one payment row per Stripe checkout session. The webhook
--    inserts the payment row as the claim before crediting bimbucks
--    or granting lifetime, so concurrent duplicate deliveries cannot
--    double-credit. No duplicate stripe_session_id values exist live
--    (checked 2026-12-12). The PayPal equivalent,
--    payments_paypal_capture_unique, already exists.
-- ------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS payments_stripe_session_unique
  ON public.payments (stripe_session_id)
  WHERE stripe_session_id IS NOT NULL;

DROP INDEX IF EXISTS public.payments_stripe_session_idx;
