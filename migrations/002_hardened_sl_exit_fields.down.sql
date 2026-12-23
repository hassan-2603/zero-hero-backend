-- Migration 002 Rollback (DOWN)

ALTER TABLE zero_hero_positions
  DROP COLUMN IF EXISTS initial_sl_placed,
  DROP COLUMN IF EXISTS initial_sl_qty,
  DROP COLUMN IF EXISTS strike_role;
