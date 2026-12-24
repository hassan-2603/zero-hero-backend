import crypto from 'node:crypto';
import type { Pool } from 'pg';
import {
  LOCKED_ZERO_HERO_RULES,
  type AccountExecutionRecord,
  type AccountSlot,
  type CapitalSizingConfig,
  type ExpiryInstrumentMeta,
  type PositionTimelineEvent,
  type ReferencePriceRecord,
  type ZeroHeroAuditEvent,
  type ZeroHeroConfig,
  type ZeroHeroDailyResult,
  type ZeroHeroIndex,
  type ZeroHeroPositionRecord,
  type ZeroHeroSessionRecord,
  type ZeroHeroSignalRecord,
} from './zeroHeroTypes.js';

export interface IZeroHeroRepository {
  getConfig(): Promise<ZeroHeroConfig>;
  updateConfig(
    patch: Partial<
      Pick<
        ZeroHeroConfig,
        | 'engineEnabled'
        | 'executionMode'
        | 'orderExecutionPolicy'
        | 'maxQuoteStalenessMs'
        | 'requireReconciledOnBoot'
        | 'participatingAccounts'
      >
    >
  ): Promise<ZeroHeroConfig>;

  getCapitalConfig(): Promise<CapitalSizingConfig>;
  updateCapitalConfig(patch: Partial<CapitalSizingConfig>): Promise<CapitalSizingConfig>;

  upsertExpiry(meta: ExpiryInstrumentMeta): Promise<number>;
  getLatestExpiries(): Promise<ExpiryInstrumentMeta[]>;

  getOrCreateSession(
    index: ZeroHeroIndex,
    expiryDate: string,
    expiryId: number | null
  ): Promise<ZeroHeroSessionRecord>;
  getActiveSessions(): Promise<ZeroHeroSessionRecord[]>;
  updateSession(session: ZeroHeroSessionRecord): Promise<ZeroHeroSessionRecord>;

  saveReferencePrices(record: ReferencePriceRecord): Promise<ReferencePriceRecord>;
  getReferencePrices(index?: ZeroHeroIndex): Promise<ReferencePriceRecord[]>;

  saveSignalIdempotent(
    signal: Omit<ZeroHeroSignalRecord, 'id' | 'createdAt'>
  ): Promise<{ signal: ZeroHeroSignalRecord; inserted: boolean }>;
  updateSignalApproval(
    signalId: number,
    status: ZeroHeroSignalRecord['approvalStatus']
  ): Promise<ZeroHeroSignalRecord | null>;
  getSignals(index?: ZeroHeroIndex): Promise<ZeroHeroSignalRecord[]>;

  upsertPosition(
    pos: Omit<ZeroHeroPositionRecord, 'id'> & { id?: number }
  ): Promise<ZeroHeroPositionRecord>;
  getOpenPositions(): Promise<ZeroHeroPositionRecord[]>;
  getAllPositions(): Promise<ZeroHeroPositionRecord[]>;

  appendPositionEvent(
    event: Omit<PositionTimelineEvent, 'id' | 'createdAt'>
  ): Promise<PositionTimelineEvent>;
  getPositionEvents(positionId: number): Promise<PositionTimelineEvent[]>;

  saveExecutionIdempotent(
    exec: Omit<AccountExecutionRecord, 'id'>
  ): Promise<{ execution: AccountExecutionRecord; inserted: boolean }>;
  getExecutions(filters?: {
    accountSlot?: AccountSlot;
    date?: string;
  }): Promise<AccountExecutionRecord[]>;

  upsertDailyResult(result: ZeroHeroDailyResult): Promise<void>;
  getDailyResults(year: number, month: number): Promise<ZeroHeroDailyResult[]>;

  appendAuditLog(
    entry: Omit<ZeroHeroAuditEvent, 'eventId' | 'createdAt'>
  ): Promise<ZeroHeroAuditEvent>;
  getAuditLogs(limit?: number): Promise<ZeroHeroAuditEvent[]>;
}

/**
 * Transactional in-memory repository (used for deterministic tests & local fallback
 * when DATABASE_URL is not configured). Enforces the exact same uniqueness and
 * idempotency constraints as PostgreSQL.
 */
export class InMemoryZeroHeroRepository implements IZeroHeroRepository {
  private config: ZeroHeroConfig = {
    strategyVersion: LOCKED_ZERO_HERO_RULES.strategyVersion,
    lockedRules: LOCKED_ZERO_HERO_RULES,
    engineEnabled: true,
    executionMode: 'LIVE_MANUAL',
    orderExecutionPolicy: 'MARKET',
    maxQuoteStalenessMs: 5000,
    requireReconciledOnBoot: true,
    ambiguityResolutionPolicy: 'BLOCK_AND_AUDIT',
    participatingAccounts: [1, 2, 3, 4],
    updatedAt: new Date().toISOString(),
  };

  private capitalConfig: CapitalSizingConfig = {
    sizingMode: 'FIXED_LOTS',
    capitalUsedPct: 50,
    fixedStartingCapital: 0,
    fixedLots: 1,
    reservedMarginPct: 0,
    confirmed: false,
    sessionLocked: false,
    sessionLockReason: null,
  };

  private nextId = 1;
  private expiries = new Map<string, ExpiryInstrumentMeta & { id: number }>();
  private sessions = new Map<string, ZeroHeroSessionRecord>();
  private references = new Map<string, ReferencePriceRecord>();
  private signals = new Map<string, ZeroHeroSignalRecord>();
  private positions = new Map<number, ZeroHeroPositionRecord>();
  private positionEvents = new Map<number, PositionTimelineEvent[]>();
  private executions = new Map<string, AccountExecutionRecord>();
  private dailyResults = new Map<string, ZeroHeroDailyResult>();
  private auditLogs: ZeroHeroAuditEvent[] = [];

  async getConfig(): Promise<ZeroHeroConfig> {
    return { ...this.config, participatingAccounts: [...this.config.participatingAccounts] };
  }

  async updateConfig(
    patch: Partial<
      Pick<
        ZeroHeroConfig,
        | 'engineEnabled'
        | 'executionMode'
        | 'orderExecutionPolicy'
        | 'maxQuoteStalenessMs'
        | 'requireReconciledOnBoot'
        | 'participatingAccounts'
      >
    >
  ): Promise<ZeroHeroConfig> {
    this.config = {
      ...this.config,
      ...patch,
      lockedRules: LOCKED_ZERO_HERO_RULES,
      strategyVersion: LOCKED_ZERO_HERO_RULES.strategyVersion,
      updatedAt: new Date().toISOString(),
    };
    return this.getConfig();
  }

  async getCapitalConfig(): Promise<CapitalSizingConfig> {
    return { ...this.capitalConfig };
  }

  async updateCapitalConfig(patch: Partial<CapitalSizingConfig>): Promise<CapitalSizingConfig> {
    this.capitalConfig = { ...this.capitalConfig, ...patch };
    return this.getCapitalConfig();
  }

  async upsertExpiry(meta: ExpiryInstrumentMeta): Promise<number> {
    const key = `${meta.index}:${meta.expiryDate}`;
    const existing = this.expiries.get(key);
    const id = existing?.id ?? this.nextId++;
    this.expiries.set(key, { ...meta, id });
    return id;
  }

  async getLatestExpiries(): Promise<ExpiryInstrumentMeta[]> {
    return Array.from(this.expiries.values()).map(({ id: _id, ...rest }) => rest);
  }

  async getOrCreateSession(
    index: ZeroHeroIndex,
    expiryDate: string,
    expiryId: number | null
  ): Promise<ZeroHeroSessionRecord> {
    const key = `${index}:${expiryDate}`;
    const existing = this.sessions.get(key);
    if (existing) return { ...existing };

    const nowIso = new Date().toISOString();
    const created: ZeroHeroSessionRecord = {
      id: this.nextId++,
      index,
      expiryDate,
      expiryId,
      state: 'WAITING_FOR_14_30',
      winningSide: null,
      tradeCount: 0,
      blockedReason: null,
      lastProcessedCandleTs: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.sessions.set(key, created);
    return { ...created };
  }

  async getActiveSessions(): Promise<ZeroHeroSessionRecord[]> {
    return Array.from(this.sessions.values()).map((s) => ({ ...s }));
  }

  async updateSession(session: ZeroHeroSessionRecord): Promise<ZeroHeroSessionRecord> {
    const key = `${session.index}:${session.expiryDate}`;
    const updated = { ...session, updatedAt: new Date().toISOString() };
    this.sessions.set(key, updated);
    return { ...updated };
  }

  async saveReferencePrices(record: ReferencePriceRecord): Promise<ReferencePriceRecord> {
    const key = `${record.index}:${record.expiryDate}`;
    this.references.set(key, { ...record });
    return { ...record };
  }

  async getReferencePrices(index?: ZeroHeroIndex): Promise<ReferencePriceRecord[]> {
    const list = Array.from(this.references.values());
    return index ? list.filter((r) => r.index === index) : list;
  }

  async saveSignalIdempotent(
    signal: Omit<ZeroHeroSignalRecord, 'id' | 'createdAt'>
  ): Promise<{ signal: ZeroHeroSignalRecord; inserted: boolean }> {
    const expiryKey = `${signal.index}:${signal.expiryDate}`;
    const existingByExpiry = Array.from(this.signals.values()).find(
      (s) => `${s.index}:${s.expiryDate}` === expiryKey
    );
    if (existingByExpiry) {
      return { signal: { ...existingByExpiry }, inserted: false };
    }

    const existingByKey = this.signals.get(signal.idempotencyKey);
    if (existingByKey) {
      return { signal: { ...existingByKey }, inserted: false };
    }

    const created: ZeroHeroSignalRecord = {
      ...signal,
      id: this.nextId++,
      createdAt: new Date().toISOString(),
    };
    this.signals.set(signal.idempotencyKey, created);
    return { signal: { ...created }, inserted: true };
  }

  async updateSignalApproval(
    signalId: number,
    status: ZeroHeroSignalRecord['approvalStatus']
  ): Promise<ZeroHeroSignalRecord | null> {
    for (const [k, s] of this.signals.entries()) {
      if (s.id === signalId) {
        const updated = { ...s, approvalStatus: status };
        this.signals.set(k, updated);
        return { ...updated };
      }
    }
    return null;
  }

  async getSignals(index?: ZeroHeroIndex): Promise<ZeroHeroSignalRecord[]> {
    const list = Array.from(this.signals.values());
    return index ? list.filter((s) => s.index === index) : list;
  }

  async upsertPosition(
    pos: Omit<ZeroHeroPositionRecord, 'id'> & { id?: number }
  ): Promise<ZeroHeroPositionRecord> {
    const existing = pos.id
      ? this.positions.get(pos.id)
      : Array.from(this.positions.values()).find(
          (p) => p.sessionId === pos.sessionId && p.accountSlot === pos.accountSlot
        );
    const id = existing?.id ?? this.nextId++;
    const saved: ZeroHeroPositionRecord = { ...pos, id };
    this.positions.set(id, saved);
    return { ...saved };
  }

  async getOpenPositions(): Promise<ZeroHeroPositionRecord[]> {
    return Array.from(this.positions.values()).filter(
      (p) => p.status !== 'CLOSED' && p.status !== 'REJECTED'
    );
  }

  async getAllPositions(): Promise<ZeroHeroPositionRecord[]> {
    return Array.from(this.positions.values()).sort((a, b) => b.id - a.id);
  }

  async appendPositionEvent(
    event: Omit<PositionTimelineEvent, 'id' | 'createdAt'>
  ): Promise<PositionTimelineEvent> {
    const saved: PositionTimelineEvent = {
      ...event,
      id: this.nextId++,
      createdAt: new Date().toISOString(),
    };
    const arr = this.positionEvents.get(event.positionId) ?? [];
    arr.push(saved);
    this.positionEvents.set(event.positionId, arr);
    return saved;
  }

  async getPositionEvents(positionId: number): Promise<PositionTimelineEvent[]> {
    return [...(this.positionEvents.get(positionId) ?? [])];
  }

  async saveExecutionIdempotent(
    exec: Omit<AccountExecutionRecord, 'id'>
  ): Promise<{ execution: AccountExecutionRecord; inserted: boolean }> {
    const existing = this.executions.get(exec.intentId);
    if (existing) {
      return { execution: { ...existing }, inserted: false };
    }
    const saved: AccountExecutionRecord = { ...exec, id: this.nextId++ };
    this.executions.set(exec.intentId, saved);
    return { execution: { ...saved }, inserted: true };
  }

  async getExecutions(filters?: {
    accountSlot?: AccountSlot;
    date?: string;
  }): Promise<AccountExecutionRecord[]> {
    let list = Array.from(this.executions.values());
    if (filters?.accountSlot) {
      list = list.filter((e) => e.accountSlot === filters.accountSlot);
    }
    if (filters?.date) {
      list = list.filter((e) => e.createdAt.startsWith(filters.date!));
    }
    return list.sort((a, b) => b.id - a.id);
  }

  async upsertDailyResult(result: ZeroHeroDailyResult): Promise<void> {
    const key = `${result.tradeDate}:${result.index}:${result.accountSlot}`;
    this.dailyResults.set(key, { ...result });
  }

  async getDailyResults(year: number, month: number): Promise<ZeroHeroDailyResult[]> {
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    return Array.from(this.dailyResults.values()).filter((r) =>
      r.tradeDate.startsWith(prefix)
    );
  }

  async appendAuditLog(
    entry: Omit<ZeroHeroAuditEvent, 'eventId' | 'createdAt'>
  ): Promise<ZeroHeroAuditEvent> {
    const saved: ZeroHeroAuditEvent = {
      ...entry,
      eventId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.auditLogs.unshift(saved);
    if (this.auditLogs.length > 500) {
      this.auditLogs.length = 500;
    }
    return saved;
  }

  async getAuditLogs(limit = 100): Promise<ZeroHeroAuditEvent[]> {
    return this.auditLogs.slice(0, limit);
  }
}

function formatPgDate(val: unknown): string {
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date) {
    // Format in Asia/Kolkata so local midnight DATE never shifts back 1 day in UTC
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(val);
  }
  return String(val).slice(0, 10);
}

/**
 * Production PostgreSQL repository backed by `pg.Pool`.
 * Enforces DB-level idempotency via UNIQUE constraints & ON CONFLICT.
 */
export class PgZeroHeroRepository implements IZeroHeroRepository {
  constructor(private readonly pool: Pool) {}

  async getConfig(): Promise<ZeroHeroConfig> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zero_hero_strategy_config WHERE id = 1'
    );
    const r = rows[0];
    return {
      strategyVersion: r?.strategy_version ?? LOCKED_ZERO_HERO_RULES.strategyVersion,
      lockedRules: LOCKED_ZERO_HERO_RULES,
      engineEnabled: Boolean(r?.engine_enabled ?? true),
      executionMode: (r?.execution_mode ?? 'LIVE_MANUAL') as ZeroHeroConfig['executionMode'],
      orderExecutionPolicy: (r?.order_execution_policy ?? 'MARKET') as ZeroHeroConfig['orderExecutionPolicy'],
      maxQuoteStalenessMs: Number(r?.max_quote_staleness_ms ?? 5000),
      requireReconciledOnBoot: Boolean(r?.require_reconciled_on_boot ?? true),
      ambiguityResolutionPolicy: 'BLOCK_AND_AUDIT',
      participatingAccounts: (r?.participating_accounts ?? [1, 2, 3, 4]) as AccountSlot[],
      updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
    };
  }

  async updateConfig(
    patch: Partial<
      Pick<
        ZeroHeroConfig,
        | 'engineEnabled'
        | 'executionMode'
        | 'orderExecutionPolicy'
        | 'maxQuoteStalenessMs'
        | 'requireReconciledOnBoot'
        | 'participatingAccounts'
      >
    >
  ): Promise<ZeroHeroConfig> {
    const current = await this.getConfig();
    const next = { ...current, ...patch };
    await this.pool.query(
      `UPDATE zero_hero_strategy_config
       SET engine_enabled = $1,
           execution_mode = $2,
           order_execution_policy = $3,
           max_quote_staleness_ms = $4,
           require_reconciled_on_boot = $5,
           participating_accounts = $6,
           updated_at = NOW()
       WHERE id = 1`,
      [
        next.engineEnabled,
        next.executionMode,
        next.orderExecutionPolicy,
        next.maxQuoteStalenessMs,
        next.requireReconciledOnBoot,
        next.participatingAccounts,
      ]
    );
    return this.getConfig();
  }

  async getCapitalConfig(): Promise<CapitalSizingConfig> {
    const { rows } = await this.pool.query('SELECT * FROM capital_settings WHERE id = 1');
    const r = rows[0];
    return {
      sizingMode: (r?.sizing_mode ?? 'FIXED_LOTS') as CapitalSizingConfig['sizingMode'],
      capitalUsedPct: Number(r?.capital_used_pct ?? 50),
      fixedStartingCapital: Number(r?.fixed_starting_capital ?? 0),
      fixedLots: Number(r?.fixed_lots ?? 1),
      reservedMarginPct: Number(r?.reserved_margin_pct ?? 0),
      confirmed: Boolean(r?.confirmed ?? false),
      sessionLocked: Boolean(r?.session_locked ?? false),
      sessionLockReason: r?.session_lock_reason ?? null,
    };
  }

  async updateCapitalConfig(patch: Partial<CapitalSizingConfig>): Promise<CapitalSizingConfig> {
    const cur = await this.getCapitalConfig();
    const next = { ...cur, ...patch };
    await this.pool.query(
      `UPDATE capital_settings
       SET sizing_mode = $1,
           capital_used_pct = $2,
           fixed_starting_capital = $3,
           fixed_lots = $4,
           reserved_margin_pct = $5,
           confirmed = $6,
           session_locked = $7,
           session_lock_reason = $8,
           updated_at = NOW()
       WHERE id = 1`,
      [
        next.sizingMode,
        next.capitalUsedPct,
        next.fixedStartingCapital,
        next.fixedLots,
        next.reservedMarginPct,
        next.confirmed,
        next.sessionLocked,
        next.sessionLockReason,
      ]
    );
    return this.getCapitalConfig();
  }

  async upsertExpiry(meta: ExpiryInstrumentMeta): Promise<number> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_expiries
        (index_name, expiry_date, exchange, is_shifted_holiday, lot_size, tick_size, strike_interval, source, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (index_name, expiry_date) DO UPDATE
       SET lot_size = EXCLUDED.lot_size,
           tick_size = EXCLUDED.tick_size,
           strike_interval = EXCLUDED.strike_interval,
           is_shifted_holiday = EXCLUDED.is_shifted_holiday,
           verified_at = EXCLUDED.verified_at
       RETURNING id`,
      [
        meta.index,
        meta.expiryDate,
        meta.exchange,
        meta.isShiftedHoliday,
        meta.lotSize,
        meta.tickSize,
        meta.strikeInterval,
        meta.source,
        meta.verifiedAt,
      ]
    );
    return Number(rows[0].id);
  }

  async getLatestExpiries(): Promise<ExpiryInstrumentMeta[]> {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (index_name) *
       FROM zero_hero_expiries
       ORDER BY index_name, expiry_date DESC`
    );
    return rows.map((r) => ({
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      exchange: r.exchange,
      isShiftedHoliday: Boolean(r.is_shifted_holiday),
      lotSize: Number(r.lot_size),
      tickSize: Number(r.tick_size),
      strikeInterval: Number(r.strike_interval),
      source: r.source,
      verifiedAt: new Date(r.verified_at).toISOString(),
    }));
  }

  async getOrCreateSession(
    index: ZeroHeroIndex,
    expiryDate: string,
    expiryId: number | null
  ): Promise<ZeroHeroSessionRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_sessions (index_name, expiry_date, expiry_id, state)
       VALUES ($1, $2, $3, 'WAITING_FOR_14_30')
       ON CONFLICT (index_name, expiry_date) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [index, expiryDate, expiryId]
    );
    const r = rows[0];
    return {
      id: Number(r.id),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      expiryId: r.expiry_id ? Number(r.expiry_id) : null,
      state: r.state,
      winningSide: r.winning_side ?? null,
      tradeCount: Number(r.trade_count),
      blockedReason: r.blocked_reason ?? null,
      lastProcessedCandleTs: r.last_processed_candle_ts ? Number(r.last_processed_candle_ts) : null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async getActiveSessions(): Promise<ZeroHeroSessionRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (index_name) *
       FROM zero_hero_sessions
       ORDER BY index_name, expiry_date DESC`
    );
    return rows.map((r) => ({
      id: Number(r.id),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      expiryId: r.expiry_id ? Number(r.expiry_id) : null,
      state: r.state,
      winningSide: r.winning_side ?? null,
      tradeCount: Number(r.trade_count),
      blockedReason: r.blocked_reason ?? null,
      lastProcessedCandleTs: r.last_processed_candle_ts ? Number(r.last_processed_candle_ts) : null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }

  async updateSession(session: ZeroHeroSessionRecord): Promise<ZeroHeroSessionRecord> {
    const { rows } = await this.pool.query(
      `UPDATE zero_hero_sessions
       SET state = $1,
           winning_side = $2,
           trade_count = $3,
           blocked_reason = $4,
           last_processed_candle_ts = $5,
           updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [
        session.state,
        session.winningSide,
        session.tradeCount,
        session.blockedReason,
        session.lastProcessedCandleTs,
        session.id,
      ]
    );
    const r = rows[0];
    return { ...session, updatedAt: new Date(r.updated_at).toISOString() };
  }

  async saveReferencePrices(record: ReferencePriceRecord): Promise<ReferencePriceRecord> {
    await this.pool.query(
      `INSERT INTO zero_hero_reference_prices
        (session_id, index_name, expiry_date, ce_contract, ce_strike, ce_token, ce_reference_premium, ce_trigger_price,
         pe_contract, pe_strike, pe_token, pe_reference_premium, pe_trigger_price, lot_size, tick_size, market_data_source, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (index_name, expiry_date) DO NOTHING`,
      [
        record.sessionId,
        record.index,
        record.expiryDate,
        record.ceContract,
        record.ceStrike,
        record.ceToken,
        record.ceReferencePremium,
        record.ceTriggerPrice,
        record.peContract,
        record.peStrike,
        record.peToken,
        record.peReferencePremium,
        record.peTriggerPrice,
        record.lotSize,
        record.tickSize,
        record.marketDataSource,
        record.observedAt,
      ]
    );
    return record;
  }

  async getReferencePrices(index?: ZeroHeroIndex): Promise<ReferencePriceRecord[]> {
    const { rows } = index
      ? await this.pool.query(
          'SELECT * FROM zero_hero_reference_prices WHERE index_name = $1 ORDER BY observed_at DESC',
          [index]
        )
      : await this.pool.query(
          'SELECT * FROM zero_hero_reference_prices ORDER BY observed_at DESC'
        );
    return rows.map((r) => ({
      sessionId: Number(r.session_id),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      ceContract: r.ce_contract,
      ceStrike: Number(r.ce_strike),
      ceToken: r.ce_token,
      ceReferencePremium: Number(r.ce_reference_premium),
      ceTriggerPrice: Number(r.ce_trigger_price),
      peContract: r.pe_contract,
      peStrike: Number(r.pe_strike),
      peToken: r.pe_token,
      peReferencePremium: Number(r.pe_reference_premium),
      peTriggerPrice: Number(r.pe_trigger_price),
      lotSize: Number(r.lot_size),
      tickSize: Number(r.tick_size),
      marketDataSource: r.market_data_source,
      observedAt: new Date(r.observed_at).toISOString(),
    }));
  }

  async saveSignalIdempotent(
    signal: Omit<ZeroHeroSignalRecord, 'id' | 'createdAt'>
  ): Promise<{ signal: ZeroHeroSignalRecord; inserted: boolean }> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_signals
        (session_id, index_name, expiry_date, idempotency_key, winning_side, contract, instrument_token,
         strike, reference_premium, trigger_price, signal_candle_time, signal_candle_close, next_candle_open_ref, approval_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (index_name, expiry_date) DO NOTHING
       RETURNING *`,
      [
        signal.sessionId,
        signal.index,
        signal.expiryDate,
        signal.idempotencyKey,
        signal.winningSide,
        signal.contract,
        signal.instrumentToken,
        signal.strike,
        signal.referencePremium,
        signal.triggerPrice,
        signal.signalCandleTime,
        signal.signalCandleClose,
        signal.nextCandleOpenRef,
        signal.approvalStatus,
      ]
    );
    if (rows.length > 0) {
      const r = rows[0];
      return {
        inserted: true,
        signal: {
          ...signal,
          id: Number(r.id),
          createdAt: new Date(r.created_at).toISOString(),
        },
      };
    }
    const existing = await this.pool.query(
      'SELECT * FROM zero_hero_signals WHERE index_name = $1 AND expiry_date = $2',
      [signal.index, signal.expiryDate]
    );
    const r = existing.rows[0];
    return {
      inserted: false,
      signal: {
        id: Number(r.id),
        sessionId: Number(r.session_id),
        index: r.index_name,
        expiryDate: formatPgDate(r.expiry_date),
        idempotencyKey: r.idempotency_key,
        winningSide: r.winning_side,
        contract: r.contract,
        instrumentToken: r.instrument_token,
        strike: r.strike ? Number(r.strike) : null,
        referencePremium: r.reference_premium ? Number(r.reference_premium) : null,
        triggerPrice: r.trigger_price ? Number(r.trigger_price) : null,
        signalCandleTime: new Date(r.signal_candle_time).toISOString(),
        signalCandleClose: Number(r.signal_candle_close),
        nextCandleOpenRef: r.next_candle_open_ref ? Number(r.next_candle_open_ref) : null,
        approvalStatus: r.approval_status,
        createdAt: new Date(r.created_at).toISOString(),
      },
    };
  }

  async updateSignalApproval(
    signalId: number,
    status: ZeroHeroSignalRecord['approvalStatus']
  ): Promise<ZeroHeroSignalRecord | null> {
    const { rows } = await this.pool.query(
      'UPDATE zero_hero_signals SET approval_status = $1 WHERE id = $2 RETURNING *',
      [status, signalId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: Number(r.id),
      sessionId: Number(r.session_id),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      idempotencyKey: r.idempotency_key,
      winningSide: r.winning_side,
      contract: r.contract,
      instrumentToken: r.instrument_token,
      strike: r.strike ? Number(r.strike) : null,
      referencePremium: r.reference_premium ? Number(r.reference_premium) : null,
      triggerPrice: r.trigger_price ? Number(r.trigger_price) : null,
      signalCandleTime: new Date(r.signal_candle_time).toISOString(),
      signalCandleClose: Number(r.signal_candle_close),
      nextCandleOpenRef: r.next_candle_open_ref ? Number(r.next_candle_open_ref) : null,
      approvalStatus: r.approval_status,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async getSignals(index?: ZeroHeroIndex): Promise<ZeroHeroSignalRecord[]> {
    const { rows } = index
      ? await this.pool.query(
          'SELECT * FROM zero_hero_signals WHERE index_name = $1 ORDER BY created_at DESC',
          [index]
        )
      : await this.pool.query('SELECT * FROM zero_hero_signals ORDER BY created_at DESC');
    return rows.map((r) => ({
      id: Number(r.id),
      sessionId: Number(r.session_id),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      idempotencyKey: r.idempotency_key,
      winningSide: r.winning_side,
      contract: r.contract,
      instrumentToken: r.instrument_token,
      strike: r.strike ? Number(r.strike) : null,
      referencePremium: r.reference_premium ? Number(r.reference_premium) : null,
      triggerPrice: r.trigger_price ? Number(r.trigger_price) : null,
      signalCandleTime: new Date(r.signal_candle_time).toISOString(),
      signalCandleClose: Number(r.signal_candle_close),
      nextCandleOpenRef: r.next_candle_open_ref ? Number(r.next_candle_open_ref) : null,
      approvalStatus: r.approval_status,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async upsertPosition(
    pos: Omit<ZeroHeroPositionRecord, 'id'> & { id?: number }
  ): Promise<ZeroHeroPositionRecord> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_positions
        (session_id, signal_id, index_name, expiry_date, account_slot, contract, instrument_token, strike,
         option_side, requested_qty, filled_qty, open_qty, avg_entry_price, initial_sl_price, active_sl_price,
         cost_stop_activation_price, cost_stop_activated, cost_stop_activated_at, target_price, exit_price,
         exit_reason, brokerage_and_charges, realized_pnl, status, initial_sl_placed, initial_sl_qty,
         opened_at, closed_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,NOW())
       ON CONFLICT (session_id, account_slot) DO UPDATE
       SET filled_qty = EXCLUDED.filled_qty,
           open_qty = EXCLUDED.open_qty,
           avg_entry_price = EXCLUDED.avg_entry_price,
           initial_sl_price = EXCLUDED.initial_sl_price,
           active_sl_price = EXCLUDED.active_sl_price,
           cost_stop_activation_price = EXCLUDED.cost_stop_activation_price,
           cost_stop_activated = EXCLUDED.cost_stop_activated,
           cost_stop_activated_at = EXCLUDED.cost_stop_activated_at,
           target_price = EXCLUDED.target_price,
           exit_price = EXCLUDED.exit_price,
           exit_reason = EXCLUDED.exit_reason,
           brokerage_and_charges = EXCLUDED.brokerage_and_charges,
           realized_pnl = EXCLUDED.realized_pnl,
           status = EXCLUDED.status,
           initial_sl_placed = EXCLUDED.initial_sl_placed,
           initial_sl_qty = EXCLUDED.initial_sl_qty,
           opened_at = EXCLUDED.opened_at,
           closed_at = EXCLUDED.closed_at,
           updated_at = NOW()
       RETURNING id, updated_at`,
      [
        pos.sessionId,
        pos.signalId,
        pos.index,
        pos.expiryDate,
        pos.accountSlot,
        pos.contract,
        pos.instrumentToken,
        pos.strike,
        pos.optionSide,
        pos.requestedQty,
        pos.filledQty,
        pos.openQty,
        pos.avgEntryPrice,
        pos.initialSlPrice,
        pos.activeSlPrice,
        pos.costStopActivationPrice,
        pos.costStopActivated,
        pos.costStopActivatedAt,
        pos.targetPrice,
        pos.exitPrice,
        pos.exitReason,
        pos.brokerageAndCharges,
        pos.realizedPnl,
        pos.status,
        Boolean(pos.initialSlPlaced ?? false),
        Number(pos.initialSlQty ?? 0),
        pos.openedAt,
        pos.closedAt,
      ]
    );
    return { ...pos, id: Number(rows[0].id), updatedAt: new Date(rows[0].updated_at).toISOString() };
  }

  private mapPosition(r: Record<string, unknown>): ZeroHeroPositionRecord {
    return {
      id: Number(r.id),
      sessionId: Number(r.session_id),
      signalId: Number(r.signal_id),
      index: r.index_name as ZeroHeroIndex,
      expiryDate: formatPgDate(r.expiry_date as string),
      accountSlot: Number(r.account_slot) as AccountSlot,
      contract: String(r.contract),
      instrumentToken: String(r.instrument_token),
      strike: Number(r.strike),
      optionSide: r.option_side as 'CE' | 'PE',
      requestedQty: Number(r.requested_qty),
      filledQty: Number(r.filled_qty),
      openQty: Number(r.open_qty),
      avgEntryPrice: Number(r.avg_entry_price),
      initialSlPrice: Number(r.initial_sl_price),
      activeSlPrice: Number(r.active_sl_price),
      costStopActivationPrice: Number(r.cost_stop_activation_price),
      costStopActivated: Boolean(r.cost_stop_activated),
      costStopActivatedAt: r.cost_stop_activated_at
        ? new Date(r.cost_stop_activated_at as string).toISOString()
        : null,
      targetPrice: Number(r.target_price),
      exitPrice: r.exit_price !== null ? Number(r.exit_price) : null,
      exitReason: (r.exit_reason as ZeroHeroPositionRecord['exitReason']) ?? null,
      brokerageAndCharges: Number(r.brokerage_and_charges),
      realizedPnl: Number(r.realized_pnl),
      status: r.status as ZeroHeroPositionRecord['status'],
      initialSlPlaced: Boolean(r.initial_sl_placed ?? false),
      initialSlQty: Number(r.initial_sl_qty ?? 0),
      openedAt: r.opened_at ? new Date(r.opened_at as string).toISOString() : null,
      closedAt: r.closed_at ? new Date(r.closed_at as string).toISOString() : null,
      updatedAt: new Date(r.updated_at as string).toISOString(),
    };
  }

  async getOpenPositions(): Promise<ZeroHeroPositionRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM zero_hero_positions WHERE status NOT IN ('CLOSED', 'REJECTED') ORDER BY id DESC`
    );
    return rows.map((r) => this.mapPosition(r));
  }

  async getAllPositions(): Promise<ZeroHeroPositionRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zero_hero_positions ORDER BY id DESC'
    );
    return rows.map((r) => this.mapPosition(r));
  }

  async appendPositionEvent(
    event: Omit<PositionTimelineEvent, 'id' | 'createdAt'>
  ): Promise<PositionTimelineEvent> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_position_events (position_id, event_type, price, quantity, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id, created_at`,
      [event.positionId, event.eventType, event.price, event.quantity, JSON.stringify(event.details)]
    );
    return {
      ...event,
      id: Number(rows[0].id),
      createdAt: new Date(rows[0].created_at).toISOString(),
    };
  }

  async getPositionEvents(positionId: number): Promise<PositionTimelineEvent[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zero_hero_position_events WHERE position_id = $1 ORDER BY created_at ASC',
      [positionId]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      positionId: Number(r.position_id),
      eventType: r.event_type,
      price: r.price !== null ? Number(r.price) : null,
      quantity: r.quantity !== null ? Number(r.quantity) : null,
      details: r.details ?? {},
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async saveExecutionIdempotent(
    exec: Omit<AccountExecutionRecord, 'id'>
  ): Promise<{ execution: AccountExecutionRecord; inserted: boolean }> {
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_account_executions
        (session_id, signal_id, position_id, account_slot, index_name, execution_mode, intent_id,
         purpose, side, contract, requested_qty, filled_qty, avg_fill_price, broker_order_id, order_status, rejection_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (intent_id) DO NOTHING
       RETURNING id`,
      [
        exec.sessionId,
        exec.signalId,
        exec.positionId,
        exec.accountSlot,
        exec.index,
        exec.executionMode,
        exec.intentId,
        exec.purpose,
        exec.side,
        exec.contract,
        exec.requestedQty,
        exec.filledQty,
        exec.avgFillPrice,
        exec.brokerOrderId,
        exec.orderStatus,
        exec.rejectionReason,
      ]
    );
    if (rows.length > 0) {
      return { execution: { ...exec, id: Number(rows[0].id) }, inserted: true };
    }
    const existing = await this.pool.query(
      'SELECT * FROM zero_hero_account_executions WHERE intent_id = $1',
      [exec.intentId]
    );
    const r = existing.rows[0];
    return {
      inserted: false,
      execution: {
        ...exec,
        id: Number(r.id),
      },
    };
  }

  async getExecutions(filters?: {
    accountSlot?: AccountSlot;
    date?: string;
  }): Promise<AccountExecutionRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filters?.accountSlot) {
      params.push(filters.accountSlot);
      conds.push(`account_slot = $${params.length}`);
    }
    if (filters?.date) {
      params.push(filters.date);
      conds.push(`DATE(created_at AT TIME ZONE 'Asia/Kolkata') = $${params.length}`);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT * FROM zero_hero_account_executions ${where} ORDER BY created_at DESC LIMIT 300`,
      params
    );
    return rows.map((r) => ({
      id: Number(r.id),
      sessionId: Number(r.session_id),
      signalId: r.signal_id ? Number(r.signal_id) : null,
      positionId: r.position_id ? Number(r.position_id) : null,
      accountSlot: Number(r.account_slot) as AccountSlot,
      index: r.index_name,
      executionMode: r.execution_mode,
      intentId: r.intent_id,
      purpose: r.purpose,
      side: r.side,
      contract: r.contract,
      requestedQty: Number(r.requested_qty),
      filledQty: Number(r.filled_qty),
      avgFillPrice: r.avg_fill_price !== null ? Number(r.avg_fill_price) : null,
      brokerOrderId: r.broker_order_id ?? null,
      orderStatus: r.order_status,
      rejectionReason: r.rejection_reason ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }

  async upsertDailyResult(result: ZeroHeroDailyResult): Promise<void> {
    await this.pool.query(
      `INSERT INTO zero_hero_daily_results
        (trade_date, index_name, expiry_date, account_slot, day_status, trades_count, win_count, loss_count, net_pnl, note, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
       ON CONFLICT (trade_date, index_name, account_slot) DO UPDATE
       SET day_status = EXCLUDED.day_status,
           trades_count = EXCLUDED.trades_count,
           win_count = EXCLUDED.win_count,
           loss_count = EXCLUDED.loss_count,
           net_pnl = EXCLUDED.net_pnl,
           note = EXCLUDED.note,
           updated_at = NOW()`,
      [
        result.tradeDate,
        result.index,
        result.expiryDate,
        result.accountSlot,
        result.dayStatus,
        result.tradesCount,
        result.winCount,
        result.lossCount,
        result.netPnl,
        result.note ?? null,
      ]
    );
  }

  async getDailyResults(year: number, month: number): Promise<ZeroHeroDailyResult[]> {
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const endMonth = month === 12 ? 1 : month + 1;
    const endYear = month === 12 ? year + 1 : year;
    const end = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
    const { rows } = await this.pool.query(
      `SELECT * FROM zero_hero_daily_results WHERE trade_date >= $1 AND trade_date < $2 ORDER BY trade_date ASC`,
      [start, end]
    );
    return rows.map((r) => ({
      tradeDate: new Date(r.trade_date).toISOString().slice(0, 10),
      index: r.index_name,
      expiryDate: formatPgDate(r.expiry_date),
      accountSlot: Number(r.account_slot) as 0 | AccountSlot,
      dayStatus: r.day_status,
      tradesCount: Number(r.trades_count),
      winCount: Number(r.win_count),
      lossCount: Number(r.loss_count),
      netPnl: Number(r.net_pnl),
      note: r.note ?? undefined,
    }));
  }

  async appendAuditLog(
    entry: Omit<ZeroHeroAuditEvent, 'eventId' | 'createdAt'>
  ): Promise<ZeroHeroAuditEvent> {
    const eventId = crypto.randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO zero_hero_audit_logs
        (event_id, index_name, expiry_date, account_slot, severity, source, message, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       RETURNING created_at`,
      [
        eventId,
        entry.index,
        entry.expiryDate,
        entry.accountSlot,
        entry.severity,
        entry.source,
        entry.message,
        JSON.stringify(entry.payload),
      ]
    );
    return {
      ...entry,
      eventId,
      createdAt: new Date(rows[0].created_at).toISOString(),
    };
  }

  async getAuditLogs(limit = 100): Promise<ZeroHeroAuditEvent[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zero_hero_audit_logs ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    return rows.map((r) => ({
      eventId: r.event_id,
      index: r.index_name ?? null,
      expiryDate: r.expiry_date ? new Date(r.expiry_date).toISOString().slice(0, 10) : null,
      accountSlot: r.account_slot ? (Number(r.account_slot) as AccountSlot) : null,
      severity: r.severity,
      source: r.source,
      message: r.message,
      payload: r.payload ?? {},
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
