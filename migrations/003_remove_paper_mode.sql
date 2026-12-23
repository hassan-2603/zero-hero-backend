-- Migration 003: Remove PAPER mode and enable live trading (LIVE_MANUAL / LIVE_AUTO)

UPDATE zero_hero_strategy_config
SET execution_mode = 'LIVE_MANUAL',
    engine_enabled = TRUE,
    updated_at = NOW()
WHERE execution_mode = 'PAPER';

ALTER TABLE zero_hero_strategy_config
  DROP CONSTRAINT IF EXISTS zero_hero_strategy_config_execution_mode_check;

ALTER TABLE zero_hero_strategy_config
  ADD CONSTRAINT zero_hero_strategy_config_execution_mode_check
  CHECK (execution_mode IN ('LIVE_MANUAL', 'LIVE_AUTO'));

ALTER TABLE zero_hero_strategy_config
  ALTER COLUMN execution_mode SET DEFAULT 'LIVE_MANUAL';

ALTER TABLE zero_hero_strategy_config
  ALTER COLUMN engine_enabled SET DEFAULT TRUE;
