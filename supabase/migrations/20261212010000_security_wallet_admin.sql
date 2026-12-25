-- Security audit 2026-12-12, findings 2, 3, 16, 17 (critical/high):
-- wallet RPCs were EXECUTE-able by authenticated (and in places PUBLIC)
-- while trusting caller-supplied user ids and prices. Every legitimate
-- caller uses the service role. This migration:
--   1. Revokes EXECUTE from PUBLIC/anon/authenticated on the six wallet
--      functions and grants it to service_role only.
--   2. Recreates each function from its latest definition with an
--      in-function caller guard (defense in depth if a grant returns).
--   3. Makes purchase_bmart_item validate price/kind/name against the
--      bmart_products catalog instead of trusting the caller.
-- NOTE: purchase_bmart_item now requires a bmart_products row for the
-- item (missing/hidden/purged rows are rejected), matching the Discord
-- bot's doBuy. Built-in shop items without a catalog row must get one
-- before this is applied or their web purchases will be rejected.

-- 1. Lock down EXECUTE -------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.credit_bimbits(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.credit_bimbucks(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.transfer_bimbucks(uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_badge_slot(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_emblem_slot(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.credit_bimbits(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.credit_bimbucks(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.transfer_bimbucks(uuid, uuid, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_badge_slot(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_emblem_slot(uuid) TO service_role;

-- 2. credit_bimbucks / credit_bimbits ---------------------------------
-- Latest definitions: 20260602023656. Guard added; body otherwise exact.
CREATE OR REPLACE FUNCTION public.credit_bimbucks(_user_id uuid, _amount integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  INSERT INTO public.wallets (user_id, bimbucks)
  VALUES (_user_id, _amount)
  ON CONFLICT (user_id) DO UPDATE
    SET bimbucks = public.wallets.bimbucks + _amount,
        updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.credit_bimbits(_user_id uuid, _amount integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  INSERT INTO public.wallets (user_id, bimbits)
  VALUES (_user_id, _amount)
  ON CONFLICT (user_id) DO UPDATE
    SET bimbits = public.wallets.bimbits + _amount,
        updated_at = now();
END;
$$;

-- 3. transfer_bimbucks -------------------------------------------------
-- Latest definition: 20260608213945. Guard added (service role, or the
-- sender themselves); body otherwise exact.
CREATE OR REPLACE FUNCTION public.transfer_bimbucks(_sender_id uuid, _recipient_id uuid, _amount integer, _note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _new_sender_balance integer;
  _transfer_id uuid;
  _sender_name text;
  _recipient_name text;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role'
     AND _sender_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF _amount IS NULL OR _amount <= 0 THEN
    RAISE EXCEPTION 'Invalid amount';
  END IF;
  IF _sender_id = _recipient_id THEN
    RAISE EXCEPTION 'Cannot send to yourself';
  END IF;

  INSERT INTO public.wallets (user_id) VALUES (_sender_id)
    ON CONFLICT (user_id) DO NOTHING;
  INSERT INTO public.wallets (user_id) VALUES (_recipient_id)
    ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.wallets
    SET bimbucks = bimbucks - _amount, updated_at = now()
    WHERE user_id = _sender_id AND bimbucks >= _amount
    RETURNING bimbucks INTO _new_sender_balance;

  IF _new_sender_balance IS NULL THEN
    RAISE EXCEPTION 'Insufficient Bimbucks';
  END IF;

  UPDATE public.wallets
    SET bimbucks = bimbucks + _amount, updated_at = now()
    WHERE user_id = _recipient_id;

  INSERT INTO public.bimbuck_transfers (sender_id, recipient_id, amount, note)
  VALUES (_sender_id, _recipient_id, _amount, _note)
  RETURNING id INTO _transfer_id;

  SELECT display_name INTO _sender_name FROM public.profiles WHERE id = _sender_id;
  SELECT display_name INTO _recipient_name FROM public.profiles WHERE id = _recipient_id;

  INSERT INTO public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  VALUES (_sender_id, 'bimbuck_transfer_sent', 'Sent to ' || COALESCE(_recipient_name, 'Player'), 'bimbucks', -_amount, NULL);

  INSERT INTO public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  VALUES (_recipient_id, 'bimbuck_transfer_received', 'Received from ' || COALESCE(_sender_name, 'Player'), 'bimbucks', _amount, NULL);

  RETURN jsonb_build_object('transfer_id', _transfer_id, 'sender_bimbucks', _new_sender_balance);
END;
$function$;

-- 4. purchase_badge_slot / purchase_emblem_slot ------------------------
-- Latest definitions: 20260608130714 (badge), 20260705232536 (emblem).
-- Guard added; bodies otherwise exact.
CREATE OR REPLACE FUNCTION public.purchase_badge_slot(_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _cost INT := 150;
  _new_bimbucks INT;
  _new_slots INT;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  INSERT INTO public.wallets (user_id) VALUES (_user_id)
    ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.wallets
    SET bimbucks = bimbucks - _cost,
        badge_slots_purchased = badge_slots_purchased + 1,
        updated_at = now()
    WHERE user_id = _user_id
      AND bimbucks >= _cost
      AND badge_slots_purchased < 1
    RETURNING bimbucks, badge_slots_purchased
    INTO _new_bimbucks, _new_slots;

  IF _new_bimbucks IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.wallets WHERE user_id = _user_id AND badge_slots_purchased >= 1) THEN
      RAISE EXCEPTION 'Max badge slots reached';
    END IF;
    RAISE EXCEPTION 'Insufficient Bimbucks';
  END IF;

  INSERT INTO public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  VALUES (_user_id, 'badge_slot_extra', 'Extra Badge Slot', 'bimbucks', _cost, 'badge');

  RETURN jsonb_build_object('bimbucks', _new_bimbucks, 'badge_slots_purchased', _new_slots);
END;
$$;

CREATE OR REPLACE FUNCTION public.purchase_emblem_slot(_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _cost INT := 150;
  _new_bimbucks INT;
  _new_slots INT;
BEGIN
  IF coalesce(auth.role(), 'service_role') <> 'service_role' THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  INSERT INTO public.wallets (user_id) VALUES (_user_id)
    ON CONFLICT (user_id) DO NOTHING;

  UPDATE public.wallets
    SET bimbucks = bimbucks - _cost,
        emblem_slots_purchased = emblem_slots_purchased + 1,
        updated_at = now()
    WHERE user_id = _user_id
      AND bimbucks >= _cost
      AND emblem_slots_purchased < 1
    RETURNING bimbucks, emblem_slots_purchased
    INTO _new_bimbucks, _new_slots;

  IF _new_bimbucks IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.wallets WHERE user_id = _user_id AND emblem_slots_purchased >= 1) THEN
      RAISE EXCEPTION 'Max emblem slots reached';
    END IF;
    RAISE EXCEPTION 'Insufficient Bimbucks';
  END IF;

  INSERT INTO public.purchase_ledger (user_id, item_id, item_name, currency, price, kind)
  VALUES (_user_id, 'emblem_slot_extra', 'Extra Emblem Slot', 'bimbucks', _cost, 'emblem');

  RETURN jsonb_build_object('bimbucks', _new_bimbucks, 'emblem_slots_purchased', _new_slots);
END;
$$;

-- 5. purchase_bmart_item ----------------------------------------------
-- Latest definition: 20260609000300. Caller guard plus catalog
-- validation added: the product is resolved from bmart_products,
-- missing/hidden/purged items are rejected, the price must equal the
-- catalog price for the chosen currency, and kind/name are derived
-- from the catalog row (category map mirrors CATEGORY_KIND in
-- src/discord/bot.ts; bplus_rewards and unknown categories have no
-- kind and are rejected). Inventory/ledger behavior otherwise exact.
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

-- 6. Re-apply the EXECUTE lockdown after CREATE OR REPLACE ------------
REVOKE EXECUTE ON FUNCTION public.credit_bimbits(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.credit_bimbucks(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.transfer_bimbucks(uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_badge_slot(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_emblem_slot(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.credit_bimbits(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.credit_bimbucks(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.transfer_bimbucks(uuid, uuid, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_bmart_item(uuid, text, text, text, integer, public.inventory_kind) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_badge_slot(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purchase_emblem_slot(uuid) TO service_role;
