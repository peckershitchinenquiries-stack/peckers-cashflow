-- =============================================================
-- Migration 080 — Weekly Report: Finance costs
--
-- ADDITIVE ONLY: one new nullable column. Safe to run before the code ships —
-- nothing deployed reads it yet. Run it BEFORE deploying the code, which writes
-- the column on every "Save figures".
--
-- A single hand-typed weekly figure, the same shape as marketing, deducted from
-- Net Margin:
--   Net Margin = Store Contribution - Aggregator - Marketing - Finance costs
--
-- Idempotent.
-- =============================================================

alter table public.weekly_reports
  add column if not exists finance_costs numeric(10,2);

comment on column public.weekly_reports.finance_costs is
  'Hand-typed finance costs for the week, GBP. Deducted from net margin.';
