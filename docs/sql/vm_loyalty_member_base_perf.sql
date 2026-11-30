-- ===========================================================================
-- vm_loyalty_member_base_perf.sql — Loyalty Customers first-load timeout fix
-- (VM Analytics, Update 291)
-- ---------------------------------------------------------------------------
-- Run ONCE in the VM Supabase project's SQL editor (the one holding the vm_*
-- raw tables), NOT the cashflow project. Idempotent: safe to re-run.
-- vm_loyalty_views.sql carries the same change, so a later full re-run of
-- that file leaves things exactly as this script does.
--
-- SYMPTOM: opening /vm-analytics/loyalty after a quiet spell shows
--   "getLoyaltyMemberBase: canceling statement due to statement timeout";
--   a refresh then loads fine.
--
-- DIAGNOSIS (reproduced against the API, 2026-11-30):
--   vm_v_loyalty_member_base was a plain view. Every sync appends a full
--   member list (~14.6k members) to vm_loyalty_earnt_redeemed, so each request
--   re-parsed and re-counted every snapshot ever taken (8 so far, ~117k rows):
--   per-row regex + vm_num_sci, a window max(), and eight COUNT(DISTINCT uuid)
--   over GROUPING SETS. The store filter applies to the aggregated output, so
--   it can't narrow the scan. Cold: 4.8s -> cancelled by anon's 3s
--   statement_timeout. Warm (pages now cached): ~2.1s, which is why a refresh
--   works. It grows by one snapshot a week, so a refresh would soon fail too.
--
-- FIX: the same pattern as mv_vm_loyalty_member_sales / _rewards_weekly.
--   Precompute the result rows (3 per snapshot, 24 today) into mv_vm_loyalty_member_base and point the
--   app-facing view at it. Same name, same columns, so no app change.
--   vm_refresh_loyalty_snapshots() refreshes every mv_vm_loyalty_* it finds,
--   and the vm-extractor loyalty step already calls it after each sync, so the
--   new snapshot lands with no extractor change. The function is re-declared
--   below so this script works even on a database still holding the older
--   two-matview version.
-- ===========================================================================

BEGIN;

-- 1. The original body, renamed. Kept off the API (section 4).
CREATE OR REPLACE VIEW vm_v_loyalty_member_base_live AS
WITH snap AS (
  SELECT
    store, week_start,
    btrim(uuid) AS uuid,
    COALESCE(vm_num_sci(balance_accrued), 0)  AS balance_accrued,
    COALESCE(vm_num_sci(balance_redeemed), 0) AS balance_redeemed,
    COALESCE(vm_num_sci(current_balance), 0)  AS current_balance,
    CASE WHEN last_activity_date ~ '^\d{4}-\d{2}-\d{2}[ T]' THEN last_activity_date::timestamptz END AS last_activity,
    max(ingested_at::timestamptz) OVER (PARTITION BY store, week_start) AS as_of
  FROM vm_loyalty_earnt_redeemed
  WHERE store IS NOT NULL AND week_start IS NOT NULL
    AND btrim(coalesce(uuid, '')) <> ''
),
flagged AS (
  SELECT
    *,
    -- 8,427 members carry exactly this timestamp: the launch bulk import,
    -- carried over with a balance and never active since.
    (last_activity = TIMESTAMPTZ '2026-04-14 01:00:03+00') AS bulk_import
  FROM snap
)
SELECT
  COALESCE(store, 'All stores')       AS store,
  week_start,
  (week_start + 6)                    AS week_end,
  week_start::text                    AS week_start_iso,
  max(as_of)                          AS as_of,
  COUNT(DISTINCT uuid)                                       AS total_members,
  COUNT(DISTINCT uuid) FILTER (WHERE bulk_import)            AS imported_members,
  COUNT(DISTINCT uuid) FILTER (WHERE NOT bulk_import)        AS active_members,
  COUNT(DISTINCT uuid) FILTER (WHERE NOT bulk_import AND last_activity >= as_of - interval '30 days') AS active_30d_members,
  COUNT(DISTINCT uuid) FILTER (WHERE NOT bulk_import AND last_activity <  as_of - interval '30 days') AS lapsed_members,
  SUM(current_balance)                                       AS points_liability,
  COALESCE(SUM(current_balance) FILTER (WHERE NOT bulk_import), 0) AS points_liability_active,
  SUM(balance_accrued)                                       AS balance_accrued,
  SUM(balance_redeemed)                                      AS balance_redeemed,
  -- Appended last: CREATE OR REPLACE VIEW can only add columns at the end.
  COUNT(DISTINCT uuid) FILTER (WHERE current_balance >= 1)   AS holding_members
FROM flagged
GROUP BY GROUPING SETS ((store, week_start), (week_start));

-- 2. Precompute it. CREATE populates immediately (a few seconds, as postgres).
--    The unique index is what lets REFRESH ... CONCURRENTLY run.
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_vm_loyalty_member_base AS
  SELECT * FROM vm_v_loyalty_member_base_live;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_vm_loyalty_member_base_pk
  ON mv_vm_loyalty_member_base (store, week_start);

-- 3. Repoint the name the app reads. Columns are identical, so CREATE OR
--    REPLACE is allowed and existing grants are kept.
CREATE OR REPLACE VIEW vm_v_loyalty_member_base AS SELECT * FROM mv_vm_loyalty_member_base;

CREATE OR REPLACE FUNCTION vm_refresh_loyalty_snapshots()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  mv record;
BEGIN
  FOR mv IN
    SELECT matviewname FROM pg_matviews
    WHERE schemaname = 'public' AND matviewname LIKE 'mv\_vm\_loyalty\_%'
    ORDER BY matviewname
  LOOP
    EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY public.%I', mv.matviewname);
  END LOOP;
END;
$$;

-- 4. Grants: the slow body and the raw matview stay off the API.
REVOKE EXECUTE ON FUNCTION vm_refresh_loyalty_snapshots() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON vm_v_loyalty_member_base_live, mv_vm_loyalty_member_base FROM anon, authenticated;
GRANT SELECT ON vm_v_loyalty_member_base TO anon, authenticated;

COMMIT;

-- ---------------------------------------------------------------------------
-- 5. CHECK (optional, run separately)
-- ---------------------------------------------------------------------------
-- Same rows as the live body (expect 0 and 0):
--   SELECT count(*) FROM (SELECT * FROM vm_v_loyalty_member_base_live
--                         EXCEPT SELECT * FROM vm_v_loyalty_member_base) d;
--   SELECT count(*) FROM (SELECT * FROM vm_v_loyalty_member_base
--                         EXCEPT SELECT * FROM vm_v_loyalty_member_base_live) d;
-- Fast path (expect a few ms, an index/seq scan on mv_vm_loyalty_member_base):
--   EXPLAIN ANALYZE SELECT * FROM vm_v_loyalty_member_base
--   WHERE store = 'All stores' ORDER BY week_start;
-- Refresh is picked up (mv_vm_loyalty_member_base should be listed):
--   SELECT matviewname FROM pg_matviews WHERE matviewname LIKE 'mv\_vm\_loyalty\_%';
