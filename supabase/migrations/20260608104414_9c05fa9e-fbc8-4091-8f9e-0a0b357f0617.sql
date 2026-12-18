DROP POLICY IF EXISTS "Users update own friendships" ON public.friendships;

CREATE POLICY "Addressee accepts pending request"
ON public.friendships
FOR UPDATE
TO authenticated
USING (auth.uid() = addressee_id AND status = 'pending')
WITH CHECK (auth.uid() = addressee_id AND status = 'accepted');

-- ------------------------------------------------------------------
-- Re-run guard appended 2026-12-18 (security audit batch A-sql-wallet).
-- The statements above are applied history; do not re-run this file
-- standalone without this guard. Superseded in fresh-setup order by
-- 20261212010000/20261212030000 and 20261218000000.
-- Superseded: 20261212030000 adds guard_friendship_update (party ids
-- immutable, addressee-only pending->accepted) and 20261218000000
-- re-asserts it. The accept policy above alone does not pin
-- requester_id; never rely on this file without those migrations.
