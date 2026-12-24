-- Migration 005: Set reserved_margin_pct default and current setting to 0 so 100% uses full available margin (never exceeding it via Floor sizing)

UPDATE capital_settings
SET reserved_margin_pct = 0.00,
    updated_at = NOW()
WHERE id = 1;

ALTER TABLE capital_settings
  ALTER COLUMN reserved_margin_pct SET DEFAULT 0.00;
