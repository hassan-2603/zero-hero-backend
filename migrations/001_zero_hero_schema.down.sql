-- Zero Hero Expiry-Day Option Buying Strategy — PostgreSQL Schema Rollback (DOWN)

DROP TABLE IF EXISTS zebu_account_preferences CASCADE;
DROP TABLE IF EXISTS capital_settings CASCADE;
DROP TABLE IF EXISTS zero_hero_audit_logs CASCADE;
DROP TABLE IF EXISTS zero_hero_daily_results CASCADE;
DROP TABLE IF EXISTS zero_hero_order_links CASCADE;
DROP TABLE IF EXISTS zero_hero_account_executions CASCADE;
DROP TABLE IF EXISTS zero_hero_position_events CASCADE;
DROP TABLE IF EXISTS zero_hero_positions CASCADE;
DROP TABLE IF EXISTS zero_hero_signals CASCADE;
DROP TABLE IF EXISTS zero_hero_reference_prices CASCADE;
DROP TABLE IF EXISTS zero_hero_sessions CASCADE;
DROP TABLE IF EXISTS zero_hero_expiries CASCADE;
DROP TABLE IF EXISTS zero_hero_strategy_config CASCADE;
