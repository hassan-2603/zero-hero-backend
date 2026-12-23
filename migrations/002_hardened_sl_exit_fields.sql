-- Migration 002: Hardened SL-LMT, Breakeven Swap, CLOSING status, and ATM/OTM strike role

ALTER TABLE zero_hero_positions
  ADD COLUMN IF NOT EXISTS initial_sl_placed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS initial_sl_qty INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS strike_role VARCHAR(8) DEFAULT 'OTM';

ALTER TABLE zero_hero_positions
  DROP CONSTRAINT IF EXISTS zero_hero_positions_status_check;

ALTER TABLE zero_hero_positions
  ADD CONSTRAINT zero_hero_positions_status_check CHECK (status IN (
    'ENTRY_PENDING',
    'OPEN',
    'COST_STOP_ACTIVE',
    'CLOSING',
    'EXIT_PENDING',
    'CLOSED',
    'REJECTED',
    'RECONCILIATION_REQUIRED'
  ));

ALTER TABLE zero_hero_account_executions
  DROP CONSTRAINT IF EXISTS zero_hero_account_executions_purpose_check;

ALTER TABLE zero_hero_account_executions
  ADD CONSTRAINT zero_hero_account_executions_purpose_check CHECK (purpose IN (
    'ENTRY',
    'INITIAL_SL',
    'BREAKEVEN_SL',
    'SL_EXIT',
    'COST_STOP_EXIT',
    'TARGET_EXIT',
    'TIME_EXIT',
    'EMERGENCY_EXIT',
    'MANUAL_EXIT'
  ));

ALTER TABLE zero_hero_account_executions
  DROP CONSTRAINT IF EXISTS zero_hero_account_executions_order_status_check;

ALTER TABLE zero_hero_account_executions
  ADD CONSTRAINT zero_hero_account_executions_order_status_check CHECK (order_status IN (
    'PENDING',
    'OPEN',
    'PARTIAL',
    'COMPLETE',
    'REJECTED',
    'CANCELLED'
  ));
