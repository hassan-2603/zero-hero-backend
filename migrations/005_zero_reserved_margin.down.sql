-- Migration 005 Rollback (DOWN)

ALTER TABLE capital_settings
  ALTER COLUMN reserved_margin_pct SET DEFAULT 10.00;
