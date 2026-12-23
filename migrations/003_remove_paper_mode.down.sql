-- Migration 003 Rollback (DOWN)

ALTER TABLE zero_hero_strategy_config
  DROP CONSTRAINT IF EXISTS zero_hero_strategy_config_execution_mode_check;

ALTER TABLE zero_hero_strategy_config
  ADD CONSTRAINT zero_hero_strategy_config_execution_mode_check
  CHECK (execution_mode IN ('PAPER', 'LIVE_MANUAL', 'LIVE_AUTO'));

ALTER TABLE zero_hero_strategy_config
  ALTER COLUMN execution_mode SET DEFAULT 'PAPER';

ALTER TABLE zero_hero_strategy_config
  ALTER COLUMN engine_enabled SET DEFAULT FALSE;
