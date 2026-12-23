import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newDb } from 'pg-mem';
import { describe, expect, it } from 'vitest';
import { simulateHistoricalExpiryDay } from '../src/services/strategies/zeroHero/historicalSimulator.js';
import type {
  OptionCandle,
  OptionContractQuote,
} from '../src/services/strategies/zeroHero/zeroHeroTypes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function istSec(date: string, hhmm: string): number {
  return Math.floor(new Date(`${date}T${hhmm}:00+05:30`).getTime() / 1000);
}

describe('Zero Hero — Historical Simulation Mode (VS[0] Rules)', () => {
  const baseChain = (date: string): OptionContractQuote[] => [
    {
      index: 'NIFTY',
      expiryDate: date,
      exchange: 'NFO',
      contract: 'NIFTY24500CE',
      token: 'CE',
      strike: 24500,
      side: 'CE',
      ltp: 20,
      lotSize: 75,
      tickSize: 0.05,
      timestampMs: istSec(date, '14:30') * 1000,
      source: 'HIST',
    },
    {
      index: 'NIFTY',
      expiryDate: date,
      exchange: 'NFO',
      contract: 'NIFTY24100PE',
      token: 'PE',
      strike: 24100,
      side: 'PE',
      ltp: 20,
      lotSize: 75,
      tickSize: 0.05,
      timestampMs: istSec(date, '14:30') * 1000,
      source: 'HIST',
    },
  ];

  const c = (
    date: string,
    hhmm: string,
    side: 'CE' | 'PE',
    o: number,
    h: number,
    l: number,
    cl: number
  ): OptionCandle => ({
    index: 'NIFTY',
    token: side,
    contract: side === 'CE' ? 'NIFTY24500CE' : 'NIFTY24100PE',
    side,
    time: istSec(date, hhmm),
    open: o,
    high: h,
    low: l,
    close: cl,
    isComplete: true,
  });

  it('simulates next-candle entry, 2x cost-stop activation, and break-even exit', () => {
    const d = '2026-12-24';
    const res = simulateHistoricalExpiryDay({
      index: 'NIFTY',
      expiryDate: d,
      underlyingSpot1430: 24300,
      lotSize: 75,
      tickSize: 0.05,
      chainAt1430: baseChain(d),
      ceCandles: [
        c(d, '14:35', 'CE', 25, 37, 24, 36), // closes >= 35 trigger
        c(d, '14:36', 'CE', 40, 82, 38, 75), // next candle open = 40; hits 2x (80) -> activates cost stop
        c(d, '14:37', 'CE', 75, 76, 39, 42), // falls back to <= 40 -> exits at BE 40
      ],
      peCandles: [
        c(d, '14:35', 'PE', 18, 19, 15, 16),
        c(d, '14:36', 'PE', 16, 17, 12, 13),
        c(d, '14:37', 'PE', 13, 14, 10, 11),
      ],
    });

    expect(res.status).toBe('TRADE');
    expect(res.winningSide).toBe('CE');
    expect(res.entryPrice).toBe(40);
    expect(res.costStopActivated).toBe(true);
    expect(res.exitReason).toBe('COST_STOP_BE');
    expect(res.exitPrice).toBe(40);
    expect(res.grossPnl).toBe(0);
  });

  it('simulates 15:15 IST compulsory time exit when neither SL nor Target is hit', () => {
    const d = '2026-12-24';
    const res = simulateHistoricalExpiryDay({
      index: 'NIFTY',
      expiryDate: d,
      underlyingSpot1430: 24300,
      lotSize: 75,
      tickSize: 0.05,
      chainAt1430: baseChain(d),
      ceCandles: [
        c(d, '14:40', 'CE', 25, 37, 24, 36), // signal
        c(d, '14:41', 'CE', 40, 55, 35, 50), // entry @ 40
        c(d, '15:14', 'CE', 50, 62, 48, 60), // closes at 15:15:00 IST -> compulsory exit @ 60
      ],
      peCandles: [
        c(d, '14:40', 'PE', 18, 19, 15, 16),
        c(d, '14:41', 'PE', 16, 17, 12, 13),
        c(d, '15:14', 'PE', 13, 14, 10, 11),
      ],
    });

    expect(res.status).toBe('TRADE');
    expect(res.exitReason).toBe('TIME_EXIT_15_15');
    expect(res.exitPrice).toBe(60);
    expect(res.grossPnl).toBe((60 - 40) * 75);
  });
});

describe('PostgreSQL Schema Migration (UP + DOWN Rollback)', () => {
  it('executes 001_zero_hero_schema.sql and cleanly rolls back with 001_zero_hero_schema.down.sql', () => {
    const db = newDb();
    const upSql = fs.readFileSync(
      path.resolve(__dirname, '../migrations/001_zero_hero_schema.sql'),
      'utf8'
    );
    const downSql = fs.readFileSync(
      path.resolve(__dirname, '../migrations/001_zero_hero_schema.down.sql'),
      'utf8'
    );

    // Apply UP migration
    db.public.none(upSql);

    // Verify seeded default config row (STOPPED + PAPER + VS[0])
    const cfg = db.public.one('SELECT * FROM zero_hero_strategy_config WHERE id = 1') as Record<
      string,
      unknown
    >;
    expect(cfg.strategy_version).toBe('VS[0]');
    expect(cfg.engine_enabled).toBe(false);
    expect(cfg.execution_mode).toBe('PAPER');

    // Verify all 4 account preference rows seeded
    const prefs = db.public.many('SELECT * FROM zebu_account_preferences ORDER BY account_slot');
    expect(prefs).toHaveLength(4);

    // Apply DOWN rollback
    db.public.none(downSql);

    // Verify tables are dropped cleanly
    expect(() => db.public.many('SELECT * FROM zero_hero_strategy_config')).toThrow();
  });
});
