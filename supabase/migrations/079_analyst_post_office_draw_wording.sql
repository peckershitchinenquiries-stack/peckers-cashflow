-- 079: AI Analyst wording only — staff say "Tuesday draw", the sheet says Post Office draw.
-- Comments only; changes no table, row, view definition or grant. Idempotent.

comment on column analyst_ro.payouts.post_office_draw is
  'POST OFFICE DRAW, GBP: cash drawn from the Post Office before paying wages on Tuesday because the pot (actual cash available) did not cover wages plus adjustments; 0 when it did. Staff may call this the "Tuesday draw" — always call it the Post Office draw. For totals over several weeks use sum(post_office_draw).';

comment on column analyst_ro.payouts.surplus_carry_forward is
  'Cash left in the pot after wages, carried into next week''s opening balance, GBP. A running balance: never sum it across weeks.';
