-- Zero Hero Expiry-Day Option Buying Strategy — PostgreSQL Schema Migration (UP)
-- Strict numeric precision, foreign keys, indexes, and DB-level idempotency constraints.

CREATE TABLE IF NOT EXISTS zero_hero_strategy_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  strategy_version VARCHAR(32) NOT NULL DEFAULT 'VS[0]',
  -- Locked strategy rules (persisted for auditability; enforced immutable by engine)
  nifty_ref_premium NUMERIC(10, 2) NOT NULL DEFAULT 20.00,
  sensex_ref_premium NUMERIC(10, 2) NOT NULL DEFAULT 60.00,
  ref_min_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 0.6000,
  ref_max_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 1.5000,
  trigger_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 1.7500,
  sl_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 0.5000,
  cost_stop_activation_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 2.0000,
  target_multiplier NUMERIC(6, 4) NOT NULL DEFAULT 3.0000,
  observation_time_ist VARCHAR(8) NOT NULL DEFAULT '14:30:00',
  entry_deadline_ist VARCHAR(8) NOT NULL DEFAULT '15:05:00',
  time_exit_ist VARCHAR(8) NOT NULL DEFAULT '15:15:00',
  max_trades_per_index_per_expiry INTEGER NOT NULL DEFAULT 1,
  -- Configurable execution parameters (defaults: STOPPED + PAPER)
  engine_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  execution_mode VARCHAR(16) NOT NULL DEFAULT 'PAPER'
    CHECK (execution_mode IN ('PAPER', 'LIVE_MANUAL', 'LIVE_AUTO')),
  order_execution_policy VARCHAR(24) NOT NULL DEFAULT 'MARKET'
    CHECK (order_execution_policy IN ('MARKET', 'LIMIT_IOC', 'LIMIT_BUFFER')),
  max_quote_staleness_ms INTEGER NOT NULL DEFAULT 5000,
  require_reconciled_on_boot BOOLEAN NOT NULL DEFAULT TRUE,
  ambiguity_resolution_policy VARCHAR(24) NOT NULL DEFAULT 'BLOCK_AND_AUDIT'
    CHECK (ambiguity_resolution_policy IN ('BLOCK_AND_AUDIT')),
  participating_accounts INTEGER[] NOT NULL DEFAULT ARRAY[1, 2, 3, 4],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO zero_hero_strategy_config (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS zero_hero_expiries (
  id BIGSERIAL PRIMARY KEY,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  exchange VARCHAR(16) NOT NULL,
  is_shifted_holiday BOOLEAN NOT NULL DEFAULT FALSE,
  lot_size INTEGER NOT NULL CHECK (lot_size > 0),
  tick_size NUMERIC(10, 4) NOT NULL CHECK (tick_size > 0),
  strike_interval NUMERIC(10, 2) NOT NULL CHECK (strike_interval > 0),
  source VARCHAR(64) NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (index_name, expiry_date)
);

CREATE INDEX IF NOT EXISTS idx_zh_expiries_lookup
  ON zero_hero_expiries (index_name, expiry_date DESC);

CREATE TABLE IF NOT EXISTS zero_hero_sessions (
  id BIGSERIAL PRIMARY KEY,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  expiry_id BIGINT REFERENCES zero_hero_expiries(id) ON DELETE RESTRICT,
  state VARCHAR(32) NOT NULL DEFAULT 'WAITING_FOR_EXPIRY' CHECK (state IN (
    'WAITING_FOR_EXPIRY',
    'WAITING_FOR_14_30',
    'CAPTURING_REFERENCES',
    'MONITORING_CE_PE',
    'ENTRY_SIGNAL_DETECTED',
    'ENTRY_ORDER_PENDING',
    'POSITION_OPEN',
    'COST_STOP_ACTIVE',
    'EXIT_ORDER_PENDING',
    'COMPLETED_SL',
    'COMPLETED_BE',
    'COMPLETED_TARGET',
    'COMPLETED_TIME_EXIT',
    'NO_TRADE',
    'BLOCKED',
    'RECONCILIATION_REQUIRED'
  )),
  winning_side VARCHAR(4) CHECK (winning_side IN ('CE', 'PE')),
  trade_count INTEGER NOT NULL DEFAULT 0 CHECK (trade_count >= 0 AND trade_count <= 1),
  blocked_reason TEXT,
  last_processed_candle_ts BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (index_name, expiry_date)
);

CREATE INDEX IF NOT EXISTS idx_zh_sessions_state
  ON zero_hero_sessions (index_name, state);

CREATE TABLE IF NOT EXISTS zero_hero_reference_prices (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES zero_hero_sessions(id) ON DELETE CASCADE,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  ce_contract VARCHAR(64) NOT NULL,
  ce_strike NUMERIC(12, 2) NOT NULL,
  ce_token VARCHAR(64) NOT NULL,
  ce_reference_premium NUMERIC(12, 4) NOT NULL,
  ce_trigger_price NUMERIC(12, 4) NOT NULL,
  pe_contract VARCHAR(64) NOT NULL,
  pe_strike NUMERIC(12, 2) NOT NULL,
  pe_token VARCHAR(64) NOT NULL,
  pe_reference_premium NUMERIC(12, 4) NOT NULL,
  pe_trigger_price NUMERIC(12, 4) NOT NULL,
  lot_size INTEGER NOT NULL CHECK (lot_size > 0),
  tick_size NUMERIC(10, 4) NOT NULL CHECK (tick_size > 0),
  market_data_source VARCHAR(64) NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  UNIQUE (session_id),
  UNIQUE (index_name, expiry_date)
);

CREATE TABLE IF NOT EXISTS zero_hero_signals (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES zero_hero_sessions(id) ON DELETE CASCADE,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  winning_side VARCHAR(12) NOT NULL CHECK (winning_side IN ('CE', 'PE', 'AMBIGUOUS')),
  contract VARCHAR(64),
  instrument_token VARCHAR(64),
  strike NUMERIC(12, 2),
  reference_premium NUMERIC(12, 4),
  trigger_price NUMERIC(12, 4),
  signal_candle_time TIMESTAMPTZ NOT NULL,
  signal_candle_close NUMERIC(12, 4) NOT NULL,
  next_candle_open_ref NUMERIC(12, 4),
  approval_status VARCHAR(24) NOT NULL DEFAULT 'AUTO_APPROVED'
    CHECK (approval_status IN ('PENDING_MANUAL', 'AUTO_APPROVED', 'MANUALLY_APPROVED', 'REJECTED', 'AMBIGUOUS_BLOCKED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (index_name, expiry_date)
);

CREATE TABLE IF NOT EXISTS zero_hero_positions (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES zero_hero_sessions(id) ON DELETE CASCADE,
  signal_id BIGINT NOT NULL REFERENCES zero_hero_signals(id) ON DELETE RESTRICT,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  account_slot INTEGER NOT NULL CHECK (account_slot BETWEEN 1 AND 4),
  contract VARCHAR(64) NOT NULL,
  instrument_token VARCHAR(64) NOT NULL,
  strike NUMERIC(12, 2) NOT NULL,
  option_side VARCHAR(4) NOT NULL CHECK (option_side IN ('CE', 'PE')),
  requested_qty INTEGER NOT NULL CHECK (requested_qty > 0),
  filled_qty INTEGER NOT NULL DEFAULT 0 CHECK (filled_qty >= 0),
  open_qty INTEGER NOT NULL DEFAULT 0 CHECK (open_qty >= 0),
  avg_entry_price NUMERIC(12, 4) NOT NULL DEFAULT 0,
  initial_sl_price NUMERIC(12, 4) NOT NULL DEFAULT 0,
  active_sl_price NUMERIC(12, 4) NOT NULL DEFAULT 0,
  cost_stop_activation_price NUMERIC(12, 4) NOT NULL DEFAULT 0,
  cost_stop_activated BOOLEAN NOT NULL DEFAULT FALSE,
  cost_stop_activated_at TIMESTAMPTZ,
  target_price NUMERIC(12, 4) NOT NULL DEFAULT 0,
  exit_price NUMERIC(12, 4),
  exit_reason VARCHAR(32),
  brokerage_and_charges NUMERIC(12, 4) NOT NULL DEFAULT 0,
  realized_pnl NUMERIC(14, 4) NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'ENTRY_PENDING' CHECK (status IN (
    'ENTRY_PENDING',
    'OPEN',
    'COST_STOP_ACTIVE',
    'EXIT_PENDING',
    'CLOSED',
    'REJECTED',
    'RECONCILIATION_REQUIRED'
  )),
  opened_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, account_slot)
);

CREATE INDEX IF NOT EXISTS idx_zh_positions_open
  ON zero_hero_positions (account_slot, status);

CREATE TABLE IF NOT EXISTS zero_hero_position_events (
  id BIGSERIAL PRIMARY KEY,
  position_id BIGINT NOT NULL REFERENCES zero_hero_positions(id) ON DELETE CASCADE,
  event_type VARCHAR(48) NOT NULL,
  price NUMERIC(12, 4),
  quantity INTEGER,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_zh_pos_events_pos
  ON zero_hero_position_events (position_id, created_at ASC);

CREATE TABLE IF NOT EXISTS zero_hero_account_executions (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES zero_hero_sessions(id) ON DELETE CASCADE,
  signal_id BIGINT REFERENCES zero_hero_signals(id) ON DELETE SET NULL,
  position_id BIGINT REFERENCES zero_hero_positions(id) ON DELETE SET NULL,
  account_slot INTEGER NOT NULL CHECK (account_slot BETWEEN 1 AND 4),
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  execution_mode VARCHAR(16) NOT NULL,
  intent_id VARCHAR(128) NOT NULL UNIQUE,
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN (
    'ENTRY',
    'SL_EXIT',
    'COST_STOP_EXIT',
    'TARGET_EXIT',
    'TIME_EXIT',
    'EMERGENCY_EXIT',
    'MANUAL_EXIT'
  )),
  side VARCHAR(8) NOT NULL CHECK (side IN ('BUY', 'SELL')),
  contract VARCHAR(64) NOT NULL,
  requested_qty INTEGER NOT NULL CHECK (requested_qty > 0),
  filled_qty INTEGER NOT NULL DEFAULT 0 CHECK (filled_qty >= 0),
  avg_fill_price NUMERIC(12, 4),
  broker_order_id VARCHAR(96),
  order_status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
    CHECK (order_status IN ('PENDING', 'OPEN', 'COMPLETE', 'REJECTED', 'CANCELLED')),
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_zh_executions_slot_date
  ON zero_hero_account_executions (account_slot, created_at DESC);

CREATE TABLE IF NOT EXISTS zero_hero_order_links (
  id BIGSERIAL PRIMARY KEY,
  execution_id BIGINT NOT NULL REFERENCES zero_hero_account_executions(id) ON DELETE CASCADE,
  account_slot INTEGER NOT NULL CHECK (account_slot BETWEEN 1 AND 4),
  client_intent_id VARCHAR(128) NOT NULL UNIQUE,
  broker_order_id VARCHAR(96),
  exchange_order_id VARCHAR(96),
  last_synced_status VARCHAR(24) NOT NULL,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS zero_hero_daily_results (
  id BIGSERIAL PRIMARY KEY,
  trade_date DATE NOT NULL,
  index_name VARCHAR(16) NOT NULL CHECK (index_name IN ('NIFTY', 'SENSEX')),
  expiry_date DATE NOT NULL,
  account_slot INTEGER NOT NULL CHECK (account_slot BETWEEN 0 AND 4), -- 0 = combined across 1..4
  day_status VARCHAR(16) NOT NULL CHECK (day_status IN ('PROFIT', 'LOSS', 'BLOCKED', 'NO_TRADE')),
  trades_count INTEGER NOT NULL DEFAULT 0,
  win_count INTEGER NOT NULL DEFAULT 0,
  loss_count INTEGER NOT NULL DEFAULT 0,
  net_pnl NUMERIC(14, 4) NOT NULL DEFAULT 0,
  note TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (trade_date, index_name, account_slot)
);

CREATE INDEX IF NOT EXISTS idx_zh_daily_results_date
  ON zero_hero_daily_results (trade_date DESC);

CREATE TABLE IF NOT EXISTS zero_hero_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  event_id VARCHAR(64) NOT NULL UNIQUE,
  index_name VARCHAR(16),
  expiry_date DATE,
  account_slot INTEGER CHECK (account_slot IS NULL OR account_slot BETWEEN 1 AND 4),
  severity VARCHAR(12) NOT NULL CHECK (severity IN ('INFO', 'SUCCESS', 'WARN', 'ERROR')),
  source VARCHAR(64) NOT NULL,
  message TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_zh_audit_logs_created
  ON zero_hero_audit_logs (created_at DESC);

-- Persistent Capital & Account Settings (zero broker secrets stored in DB)
CREATE TABLE IF NOT EXISTS capital_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  sizing_mode VARCHAR(24) NOT NULL DEFAULT 'FIXED_LOTS'
    CHECK (sizing_mode IN ('COMPOUNDING_PCT', 'FIXED_CAPITAL_PCT', 'FIXED_LOTS')),
  capital_used_pct NUMERIC(6, 2) NOT NULL DEFAULT 50.00 CHECK (capital_used_pct > 0 AND capital_used_pct <= 100),
  fixed_starting_capital NUMERIC(16, 2) NOT NULL DEFAULT 0 CHECK (fixed_starting_capital >= 0),
  fixed_lots INTEGER NOT NULL DEFAULT 1 CHECK (fixed_lots >= 1),
  reserved_margin_pct NUMERIC(6, 2) NOT NULL DEFAULT 10.00 CHECK (reserved_margin_pct >= 0 AND reserved_margin_pct < 100),
  confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  session_locked BOOLEAN NOT NULL DEFAULT FALSE,
  session_lock_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO capital_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS zebu_account_preferences (
  account_slot INTEGER PRIMARY KEY CHECK (account_slot BETWEEN 1 AND 4),
  execution_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO zebu_account_preferences (account_slot, execution_enabled)
VALUES (1, FALSE), (2, FALSE), (3, FALSE), (4, FALSE)
ON CONFLICT (account_slot) DO NOTHING;
