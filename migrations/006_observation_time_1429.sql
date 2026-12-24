-- Migration 006: Update Zero Hero observation time from 14:30:00 IST to 14:29:00 IST

UPDATE zero_hero_strategy_config
SET observation_time_ist = '14:29:00',
    updated_at = NOW()
WHERE id = 1;

ALTER TABLE zero_hero_strategy_config
  ALTER COLUMN observation_time_ist SET DEFAULT '14:29:00';
