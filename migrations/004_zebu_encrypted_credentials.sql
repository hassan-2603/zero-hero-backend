-- Migration 004: Encrypted Zebu MYNT Credentials & Session Bundle Storage (AES-256-GCM)

CREATE TABLE IF NOT EXISTS zebu_account_credentials (
  account_slot INTEGER PRIMARY KEY CHECK (account_slot BETWEEN 1 AND 4),
  client_id VARCHAR(64),
  vendor_code VARCHAR(64),
  imei VARCHAR(64) NOT NULL DEFAULT 'zero-hero-terminal',
  encrypted_password TEXT,
  encrypted_api_key TEXT,
  encrypted_totp_secret TEXT,
  encrypted_session_bundle TEXT,
  session_expires_at TIMESTAMPTZ,
  available_margin NUMERIC(16, 2) NOT NULL DEFAULT 0,
  cash NUMERIC(16, 2) NOT NULL DEFAULT 0,
  payin NUMERIC(16, 2) NOT NULL DEFAULT 0,
  collateral NUMERIC(16, 2) NOT NULL DEFAULT 0,
  margin_used NUMERIC(16, 2) NOT NULL DEFAULT 0,
  last_verified_at TIMESTAMPTZ,
  last_login_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
