import { describe, expect, it } from 'vitest';
import { CandleProcessor } from '../src/services/strategies/zeroHero/candleProcessor.js';
import { EntrySignalService } from '../src/services/strategies/zeroHero/entrySignalService.js';
import { ExpiryResolver } from '../src/services/strategies/zeroHero/expiryResolver.js';
import {
  isPremiumInAcceptableRange,
  selectZeroHeroOptions,
} from '../src/services/strategies/zeroHero/optionSelector.js';
import {
  computeRiskLevels,
  evaluateHistoricalCandleRisk,
  evaluateLiveTickRisk,
} from '../src/services/strategies/zeroHero/riskManager.js';
import { calculateTriggers } from '../src/services/strategies/zeroHero/triggerCalculator.js';
import type {
  OptionCandle,
  OptionContractQuote,
  ReferencePriceRecord,
  ZeroHeroPositionRecord,
} from '../src/services/strategies/zeroHero/zeroHeroTypes.js';

function istEpochSec(dateStr: string, hhmm: string): number {
  return Math.floor(new Date(`${dateStr}T${hhmm}:00+05:30`).getTime() / 1000);
}

describe('Zero Hero — Reference Price Selection (14:30 IST)', () => {
  it('enforces exact NIFTY (₹12–₹30) and SENSEX (₹36–₹90) premium bounds', () => {
    expect(isPremiumInAcceptableRange('NIFTY', 12)).toBe(true);
    expect(isPremiumInAcceptableRange('NIFTY', 30)).toBe(true);
    expect(isPremiumInAcceptableRange('NIFTY', 11.99)).toBe(false);
    expect(isPremiumInAcceptableRange('NIFTY', 30.01)).toBe(false);

    expect(isPremiumInAcceptableRange('SENSEX', 36)).toBe(true);
    expect(isPremiumInAcceptableRange('SENSEX', 90)).toBe(true);
    expect(isPremiumInAcceptableRange('SENSEX', 35.99)).toBe(false);
    expect(isPremiumInAcceptableRange('SENSEX', 90.01)).toBe(false);
  });

  it('selects OTM CE and OTM PE independently and computes triggers from actual observed premiums', () => {
    const nowMs = Date.now();
    const chain: OptionContractQuote[] = [
      {
        index: 'NIFTY',
        expiryDate: '2026-12-24',
        exchange: 'NFO',
        contract: 'NIFTY24DEC24500CE',
        token: 'CE1',
        strike: 24500,
        side: 'CE',
        ltp: 20,
        lotSize: 75,
        tickSize: 0.05,
        timestampMs: nowMs,
        source: 'ZEBU_FEED',
      },
      {
        index: 'NIFTY',
        expiryDate: '2026-12-24',
        exchange: 'NFO',
        contract: 'NIFTY24DEC24100PE',
        token: 'PE1',
        strike: 24100,
        side: 'PE',
        ltp: 18,
        lotSize: 75,
        tickSize: 0.05,
        timestampMs: nowMs,
        source: 'ZEBU_FEED',
      },
    ];

    const res = selectZeroHeroOptions({
      index: 'NIFTY',
      expiryDate: '2026-12-24',
      underlyingSpot: 24300,
      chainQuotes: chain,
      nowMs,
      maxStalenessMs: 5000,
    });

    expect(res.ok).toBe(true);
    expect(res.ce?.ltp).toBe(20);
    expect(res.pe?.ltp).toBe(18);

    const triggers = calculateTriggers(res.ce!.ltp, res.pe!.ltp);
    expect(triggers.ceTriggerPrice).toBe(35);
    expect(triggers.peTriggerPrice).toBe(31.5);
  });

  it('rejects out-of-range options without silent substitution', () => {
    const nowMs = Date.now();
    const res = selectZeroHeroOptions({
      index: 'SENSEX',
      expiryDate: '2026-12-25',
      exchange: 'BFO',
      underlyingSpot: 80000,
      chainQuotes: [
        {
          index: 'SENSEX',
          expiryDate: '2026-12-25',
          exchange: 'BFO',
          contract: 'SENSEX25DEC80500CE',
          token: 'SCE',
          strike: 80500,
          side: 'CE',
          ltp: 35, // below 36
          lotSize: 20,
          tickSize: 0.05,
          timestampMs: nowMs,
          source: 'ZEBU_FEED',
        },
        {
          index: 'SENSEX',
          expiryDate: '2026-12-25',
          exchange: 'BFO',
          contract: 'SENSEX25DEC79500PE',
          token: 'SPE',
          strike: 79500,
          side: 'PE',
          ltp: 70,
          lotSize: 20,
          tickSize: 0.05,
          timestampMs: nowMs,
          source: 'ZEBU_FEED',
        },
      ],
      nowMs,
      maxStalenessMs: 5000,
    } as Parameters<typeof selectZeroHeroOptions>[0]);

    expect(res.ok).toBe(false);
    expect(res.failureReason).toContain('OTM CE within ₹36–₹90');
  });
});

describe('Zero Hero — Entry Confirmation & Ambiguity Handling', () => {
  const entryService = new EntrySignalService();
  const ref: ReferencePriceRecord = {
    sessionId: 1,
    index: 'NIFTY',
    expiryDate: '2026-12-24',
    ceContract: 'NIFTY24DEC24500CE',
    ceStrike: 24500,
    ceToken: 'CE_TOK',
    ceReferencePremium: 20,
    ceTriggerPrice: 35,
    peContract: 'NIFTY24DEC24100PE',
    peStrike: 24100,
    peToken: 'PE_TOK',
    peReferencePremium: 18,
    peTriggerPrice: 31.5,
    lotSize: 75,
    tickSize: 0.05,
    marketDataSource: 'ZEBU_FEED',
    observedAt: '2026-12-24T09:00:00Z',
  };

  const makeCandle = (
    side: 'CE' | 'PE',
    hhmm: string,
    high: number,
    close: number,
    isComplete = true
  ): OptionCandle => ({
    index: 'NIFTY',
    token: side === 'CE' ? 'CE_TOK' : 'PE_TOK',
    contract: side === 'CE' ? ref.ceContract : ref.peContract,
    side,
    time: istEpochSec('2026-12-24', hhmm),
    open: close - 2,
    high,
    low: close - 3,
    close,
    isComplete,
  });

  it('triggers CE when CE closes at exact 1.75x trigger first', () => {
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '14:35', 36, 35),
      peCandle: makeCandle('PE', '14:35', 22, 19),
    });
    expect(out.kind).toBe('SIGNAL');
    if (out.kind === 'SIGNAL') expect(out.winningSide).toBe('CE');
  });

  it('triggers PE when PE reaches 1.75x first', () => {
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '14:35', 25, 22),
      peCandle: makeCandle('PE', '14:35', 33, 32),
    });
    expect(out.kind).toBe('SIGNAL');
    if (out.kind === 'SIGNAL') expect(out.winningSide).toBe('PE');
  });

  it('does NOT trigger if candle touches trigger on high but closes below trigger', () => {
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '14:36', 38, 34.95),
      peCandle: makeCandle('PE', '14:36', 35, 31.45),
    });
    expect(out.kind).toBe('NO_SIGNAL');
  });

  it('ignores unfinished candles', () => {
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '14:36', 40, 40, false),
      peCandle: makeCandle('PE', '14:36', 20, 20, true),
    });
    expect(out.kind).toBe('NO_SIGNAL');
  });

  it('blocks entry after 15:05 IST deadline', () => {
    // 15:05 candle closes at 15:06 IST -> after 15:05:00 deadline
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '15:05', 40, 40),
      peCandle: makeCandle('PE', '15:05', 20, 20),
    });
    expect(out.kind).toBe('DEADLINE_PASSED');
  });

  it('handles simultaneous CE and PE trigger deterministically without arbitrary preference', () => {
    const out = entryService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: makeCandle('CE', '14:40', 38, 36),
      peCandle: makeCandle('PE', '14:40', 34, 32),
    });
    expect(out.kind).toBe('AMBIGUOUS_SIMULTANEOUS_SIGNAL');
  });

  it('deduplicates repeated completed candles', () => {
    const proc = new CandleProcessor();
    const c = makeCandle('CE', '14:35', 36, 35);
    const nowMs = (c.time + 61) * 1000;
    expect(
      proc.validateAndAccept({
        candle: c,
        expectedIndex: 'NIFTY',
        expectedToken: 'CE_TOK',
        expectedSide: 'CE',
        nowMs,
      }).accepted
    ).toBe(true);
    expect(
      proc.validateAndAccept({
        candle: c,
        expectedIndex: 'NIFTY',
        expectedToken: 'CE_TOK',
        expectedSide: 'CE',
        nowMs,
      }).accepted
    ).toBe(false);
  });
});

describe('Zero Hero — Risk Management (50% SL, 2x Cost-Stop, 3x Target, SL Priority)', () => {
  const basePos = (overrides?: Partial<ZeroHeroPositionRecord>): ZeroHeroPositionRecord => {
    const levels = computeRiskLevels(40, false);
    return {
      id: 1,
      sessionId: 1,
      signalId: 1,
      index: 'NIFTY',
      expiryDate: '2026-12-24',
      accountSlot: 1,
      contract: 'NIFTY24DEC24500CE',
      instrumentToken: 'CE_TOK',
      strike: 24500,
      optionSide: 'CE',
      requestedQty: 75,
      filledQty: 75,
      openQty: 75,
      avgEntryPrice: 40,
      initialSlPrice: levels.initialSlPrice,
      activeSlPrice: levels.activeSlPrice,
      costStopActivationPrice: levels.costStopActivationPrice,
      costStopActivated: false,
      costStopActivatedAt: null,
      targetPrice: levels.targetPrice,
      exitPrice: null,
      exitReason: null,
      brokerageAndCharges: 0,
      realizedPnl: 0,
      status: 'OPEN',
      openedAt: '2026-12-24T09:10:00Z',
      closedAt: null,
      updatedAt: '2026-12-24T09:10:00Z',
      ...overrides,
    };
  };

  it('calculates exact SL ₹20, Cost-Stop activation ₹80, Target ₹120 for ₹40 entry', () => {
    const levels = computeRiskLevels(40, false);
    expect(levels.initialSlPrice).toBe(20);
    expect(levels.activeSlPrice).toBe(20);
    expect(levels.costStopActivationPrice).toBe(80);
    expect(levels.targetPrice).toBe(120);
  });

  it('activates cost-stop at ₹80 and exits at break-even ₹40 if price falls back', () => {
    const pos = basePos();
    const act = evaluateLiveTickRisk(pos, 80);
    expect(act.kind).toBe('ACTIVATE_COST_STOP');
    if (act.kind === 'ACTIVATE_COST_STOP') expect(act.newSlPrice).toBe(40);

    const bePos = basePos({ costStopActivated: true, activeSlPrice: 40, status: 'COST_STOP_ACTIVE' });
    const exitAct = evaluateLiveTickRisk(bePos, 40);
    expect(exitAct.kind).toBe('EXIT');
    if (exitAct.kind === 'EXIT') expect(exitAct.exitReason).toBe('COST_STOP_BE');
  });

  it('exits full position at initial SL ₹20 and target ₹120', () => {
    const pos = basePos();
    const slAct = evaluateLiveTickRisk(pos, 20);
    expect(slAct.kind).toBe('EXIT');
    if (slAct.kind === 'EXIT') expect(slAct.exitReason).toBe('SL');

    const tgtAct = evaluateLiveTickRisk(pos, 120);
    expect(tgtAct.kind).toBe('EXIT');
    if (tgtAct.kind === 'EXIT') expect(tgtAct.exitReason).toBe('TARGET');
  });

  it('applies conservative SL priority when same historical candle touches both SL and target', () => {
    const pos = basePos();
    const res = evaluateHistoricalCandleRisk(pos, {
      index: 'NIFTY',
      token: 'CE_TOK',
      contract: pos.contract,
      side: 'CE',
      time: istEpochSec('2026-12-24', '14:50'),
      open: 50,
      high: 130, // above target 120
      low: 15, // below SL 20
      close: 100,
      isComplete: true,
    });
    expect(res.exitReason).toBe('SL');
    expect(res.exitPrice).toBe(20);
  });

  it('resolves independent expiry calendars including holiday-shifted expiries', async () => {
    const resolver = new ExpiryResolver({
      getUpcomingExpiries: async (index) =>
        index === 'NIFTY'
          ? [
              {
                index: 'NIFTY',
                exchange: 'NFO',
                expiryDate: '2026-12-23', // shifted Wednesday due to Thursday holiday
                lotSize: 75,
                tickSize: 0.05,
                strikeInterval: 50,
                isShiftedHoliday: true,
                source: 'ZEBU_MASTER',
              },
            ]
          : [
              {
                index: 'SENSEX',
                exchange: 'BFO',
                expiryDate: '2026-12-25',
                lotSize: 20,
                tickSize: 0.05,
                strikeInterval: 100,
                isShiftedHoliday: false,
                source: 'ZEBU_MASTER',
              },
            ],
    });

    const niftyRes = await resolver.resolveForDate('NIFTY', '2026-12-23');
    const sensexRes = await resolver.resolveForDate('SENSEX', '2026-12-23');
    expect(niftyRes.eligible).toBe(true);
    expect(niftyRes.expiry?.isShiftedHoliday).toBe(true);
    expect(sensexRes.eligible).toBe(false);
  });
});
