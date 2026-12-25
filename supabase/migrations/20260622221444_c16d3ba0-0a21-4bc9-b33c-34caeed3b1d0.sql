REVOKE SELECT (raw) ON public.payments FROM authenticated;
REVOKE SELECT (raw) ON public.payments FROM anon;

-- ------------------------------------------------------------------
-- Re-run guard appended 2026-12-18 (security audit batch A-sql-wallet).
-- The statements above are applied history; do not re-run this file
-- standalone without this guard. Superseded in fresh-setup order by
-- 20261212010000/20261212030000 and 20261218000000.
-- Column-level REVOKE does not subtract from a table-level grant.
revoke select on public.payments from anon, authenticated;
do $$
declare cols text;
begin
  select string_agg(quote_ident(column_name), ', ') into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'payments'
     and column_name <> 'raw';
  execute 'grant select (' || cols || ') on public.payments to authenticated';
end $$;
