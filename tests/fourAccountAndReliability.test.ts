import { describe, expect, it } from 'vitest';
import { computeAccountOrderSize } from '../src/services/strategies/zeroHero/accountExecutionDispatcher.js';
import { ExpiryResolver } from '../src/services/strategies/zeroHero/expiryResolver.js';
import { ZeroHeroEngine } from '../src/services/strategies/zeroHero/zeroHeroEngine.js';
import { InMemoryZeroHeroRepository } from '../src/services/strategies/zeroHero/zeroHeroRepository.js';
import { ZeroHeroScheduler } from '../src/services/strategies/zeroHero/zeroHeroScheduler.js';
import { ZebuMarketDataFeed } from '../src/services/zebu/zebuMarketData.js';
import type {
  AccountSlot,
  BrokerAccountSnapshot,
  BrokerOpenOrderSnapshot,
  BrokerOrderRequest,
  BrokerOrderResponse,
  BrokerPositionSnapshot,
  IBrokerExecutionAdapter,
  OptionCandle,
  OptionContractQuote,
} from '../src/services/strategies/zeroHero/zeroHeroTypes.js';

class MockFourAccountBroker implements IBrokerExecutionAdapter {
  accounts: BrokerAccountSnapshot[] = [
    { accountSlot: 1, connected: true, executionEnabled: true, availableMargin: 100_000, maskedClientId: 'ZB**01' },
    { accountSlot: 2, connected: true, executionEnabled: true, availableMargin: 100_000, maskedClientId: 'ZB**02' },
    { accountSlot: 3, connected: false, executionEnabled: true, availableMargin: 100_000, maskedClientId: null }, // disconnected
    { accountSlot: 4, connected: true, executionEnabled: false, availableMargin: 100_000, maskedClientId: 'ZB**04' }, // paused
  ];
  placedOrders: BrokerOrderRequest[] = [];
  openPositionsBySlot = new Map<AccountSlot, BrokerPositionSnapshot[]>();
  customBehavior?: (req: BrokerOrderRequest) => BrokerOrderResponse;

  async getAccountSnapshots(): Promise<BrokerAccountSnapshot[]> {
    return this.accounts;
  }

  async placeOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    this.placedOrders.push(req);
    if (this.customBehavior) {
      return this.customBehavior(req);
    }
    const price = req.referencePrice ?? 40;
    if (req.side === 'BUY') {
      this.openPositionsBySlot.set(req.accountSlot, [
        { accountSlot: req.accountSlot, contract: req.contract, token: req.token, netQty: req.quantity, avgPrice: price },
      ]);
    } else {
      this.openPositionsBySlot.set(req.accountSlot, []);
    }
    return {
      accepted: true,
      brokerOrderId: `MOCK-${req.accountSlot}-${this.placedOrders.length}`,
      status: 'COMPLETE',
      filledQty: req.quantity,
      avgFillPrice: price,
      rejectionReason: null,
    };
  }

  async cancelOrder(): Promise<{ cancelled: boolean }> {
    return { cancelled: true };
  }
  async getOrderStatus(): Promise<BrokerOpenOrderSnapshot | null> {
    return null;
  }
  async getOpenPositions(accountSlot: AccountSlot): Promise<BrokerPositionSnapshot[]> {
    return this.openPositionsBySlot.get(accountSlot) ?? [];
  }
  async getOpenOrders(): Promise<BrokerOpenOrderSnapshot[]> {
    return [];
  }
}

describe('Zero Hero — Four-Account Parallel Execution, Sizing & Reliability', () => {
  it('computes exact capital allocation without ever rounding upward or exceeding capital', () => {
    const res = computeAccountOrderSize({
      account: {
        accountSlot: 1,
        connected: true,
        executionEnabled: true,
        availableMargin: 100_000,
        maskedClientId: 'ZB**01',
      },
      capitalConfig: {
        sizingMode: 'COMPOUNDING_PCT',
        capitalUsedPct: 50,
        fixedStartingCapital: 0,
        fixedLots: 1,
        reservedMarginPct: 10, // usable = 90,000 -> 50% = 45,000
        confirmed: true,
        sessionLocked: false,
        sessionLockReason: null,
      },
      optionPremium: 40,
      officialLotSize: 75, // 1 lot = ₹3,000 -> 45,000 / 3,000 = 15 lots
    });

    expect(res.affordableLots).toBe(15);
    expect(res.orderQuantity).toBe(15 * 75);
    expect(res.affordableLots * 40 * 75).toBeLessThanOrEqual(res.allocatedCapital);
  });

  it('fans out one NIFTY signal to eligible connected/enabled accounts only and isolates failures & exits', async () => {
    const repo = new InMemoryZeroHeroRepository();
    await repo.updateConfig({
      engineEnabled: true,
      executionMode: 'LIVE_AUTO',
      requireReconciledOnBoot: false,
    });
    await repo.updateCapitalConfig({ sizingMode: 'FIXED_LOTS', fixedLots: 2, confirmed: true });

    const broker = new MockFourAccountBroker();
    // Acc 1 gets full fill (150 qty @ ₹40), Acc 2 gets REJECTED, Acc 3 is disconnected, Acc 4 is paused
    broker.customBehavior = (req) => {
      if (req.accountSlot === 2 && req.side === 'BUY') {
        return {
          accepted: false,
          brokerOrderId: null,
          status: 'REJECTED',
          filledQty: 0,
          avgFillPrice: null,
          rejectionReason: 'RMS: Margin shortfall on Account 2',
        };
      }
      if (req.orderType === 'SL-LMT') {
        return {
          accepted: true,
          brokerOrderId: `SL-${req.accountSlot}`,
          status: 'PENDING',
          filledQty: 0,
          avgFillPrice: null,
          rejectionReason: null,
        };
      }
      if (req.side === 'BUY') {
        broker.openPositionsBySlot.set(req.accountSlot, [
          {
            accountSlot: req.accountSlot,
            contract: req.contract,
            token: req.token,
            netQty: req.quantity,
            avgPrice: 40,
          },
        ]);
      } else {
        broker.openPositionsBySlot.set(req.accountSlot, []);
      }
      return {
        accepted: true,
        brokerOrderId: `ORD-${req.accountSlot}-${req.side}`,
        status: 'COMPLETE',
        filledQty: req.quantity,
        avgFillPrice: req.side === 'BUY' ? 40 : 120,
        rejectionReason: null,
      };
    };

    const resolver = new ExpiryResolver({
      getUpcomingExpiries: async (index) => [
        {
          index,
          exchange: index === 'NIFTY' ? 'NFO' : 'BFO',
          expiryDate: '2026-12-24',
          lotSize: index === 'NIFTY' ? 75 : 20,
          tickSize: 0.05,
          strikeInterval: index === 'NIFTY' ? 50 : 100,
          source: 'ZEBU_MASTER',
        },
      ],
    });

    const engine = new ZeroHeroEngine({ repo, expiryResolver: resolver, broker });
    await engine.evaluateExpiryForDate('NIFTY', '2026-12-24');
    await engine.evaluateExpiryForDate('SENSEX', '2026-12-24');

    const observedAt = new Date('2026-12-24T14:30:00+05:30');
    const quotes: OptionContractQuote[] = [
      {
        index: 'NIFTY',
        expiryDate: '2026-12-24',
        exchange: 'NFO',
        contract: 'NIFTY24DEC24500CE',
        token: 'N_CE',
        strike: 24500,
        side: 'CE',
        ltp: 20,
        lotSize: 75,
        tickSize: 0.05,
        timestampMs: observedAt.getTime(),
        source: 'ZEBU_FEED',
      },
      {
        index: 'NIFTY',
        expiryDate: '2026-12-24',
        exchange: 'NFO',
        contract: 'NIFTY24DEC24100PE',
        token: 'N_PE',
        strike: 24100,
        side: 'PE',
        ltp: 20,
        lotSize: 75,
        tickSize: 0.05,
        timestampMs: observedAt.getTime(),
        source: 'ZEBU_FEED',
      },
    ];

    const cap = await engine.capture1430References({
      index: 'NIFTY',
      underlyingSpot: 24300,
      chainQuotes: quotes,
      observedAt,
    });
    expect(cap.ok).toBe(true);

    // Completed 1m candle at 14:35 IST where CE closes at 36 (>= 35 trigger)
    const candleTime = Math.floor(new Date('2026-12-24T14:35:00+05:30').getTime() / 1000);
    const ceCandle: OptionCandle = {
      index: 'NIFTY',
      token: 'N_CE',
      contract: 'NIFTY24DEC24500CE',
      side: 'CE',
      time: candleTime,
      open: 30,
      high: 38,
      low: 29,
      close: 36,
      isComplete: true,
    };
    const peCandle: OptionCandle = {
      index: 'NIFTY',
      token: 'N_PE',
      contract: 'NIFTY24DEC24100PE',
      side: 'PE',
      time: candleTime,
      open: 18,
      high: 19,
      low: 15,
      close: 16,
      isComplete: true,
    };

    const nowMs = (candleTime + 61) * 1000;
    await engine.onCompletedOptionCandle(ceCandle, nowMs);
    await engine.onCompletedOptionCandle(peCandle, nowMs);

    // Only Acc 1 & Acc 2 should have received BUY orders (Acc 3 disconnected, Acc 4 paused)
    expect(
      broker.placedOrders.filter((o) => o.side === 'BUY').map((o) => o.accountSlot).sort()
    ).toEqual([1, 2]);
    // Acc 1 also immediately placed its one-time initial exchange SL-LMT (-50%)
    expect(broker.placedOrders.filter((o) => o.orderType === 'SL-LMT')).toHaveLength(1);

    // Acc 1 should be OPEN even though Acc 2 was REJECTED; SENSEX remains independent
    const open = await repo.getOpenPositions();
    expect(open).toHaveLength(1);
    expect(open[0].accountSlot).toBe(1);
    expect(open[0].avgEntryPrice).toBe(40);
    expect(open[0].initialSlPrice).toBe(20);
    expect(open[0].targetPrice).toBe(120);
    expect(engine.getLiveStatusSnapshot().SENSEX.state).toBe('WAITING_FOR_14_30');

    // Restart recovery test: new engine instance on same repo reconciles open position
    const restartedEngine = new ZeroHeroEngine({ repo, expiryResolver: resolver, broker });
    const recovery = await restartedEngine.initializeAndRecover();
    expect(recovery.reconciled).toBe(true);

    // Target hit @ ₹120 closes Acc 1 cleanly
    await restartedEngine.onOptionTick('N_CE', 120);
    expect(await repo.getOpenPositions()).toHaveLength(0);
    const allPos = await repo.getAllPositions();
    expect(allPos[0].exitReason).toBe('TARGET');
    expect(allPos[0].realizedPnl).toBe((120 - 40) * 150);
  });

  it('prevents duplicate scheduler invocations on repeated ticks', async () => {
    let obsCount = 0;
    let deadlineCount = 0;
    let timeExitCount = 0;

    const scheduler = new ZeroHeroScheduler({
      on1430Observation: async () => {
        obsCount += 1;
      },
      on1505EntryDeadline: async () => {
        deadlineCount += 1;
      },
      on1515TimeExit: async () => {
        timeExitCount += 1;
      },
    });

    const t1430 = new Date('2026-12-24T14:30:05+05:30');
    await scheduler.tick(t1430);
    await scheduler.tick(t1430); // duplicate tick
    expect(obsCount).toBe(2); // 1 for NIFTY + 1 for SENSEX

    const t1515 = new Date('2026-12-24T15:15:01+05:30');
    await scheduler.tick(t1515);
    await scheduler.tick(t1515);
    expect(deadlineCount).toBe(2);
    expect(timeExitCount).toBe(2);
  });

  it('emergency stop halts new entries and tags open exits distinctly as EMERGENCY_EXIT', async () => {
    const repo = new InMemoryZeroHeroRepository();
    await repo.updateConfig({ engineEnabled: true, executionMode: 'LIVE_AUTO' });
    const broker = new MockFourAccountBroker();
    broker.openPositionsBySlot.set(1, [
      {
        accountSlot: 1,
        contract: 'NIFTY24DEC24500CE',
        token: 'N_CE',
        netQty: 75,
        avgPrice: 40,
      },
    ]);
    const resolver = new ExpiryResolver({ getUpcomingExpiries: async () => [] });
    const engine = new ZeroHeroEngine({
      repo,
      expiryResolver: resolver,
      broker,
      rateLimitMinIntervalMs: 0,
      pollIntervalMs: 0,
    });

    await repo.upsertPosition({
      sessionId: 99,
      signalId: 99,
      index: 'NIFTY',
      expiryDate: '2026-12-24',
      accountSlot: 1,
      contract: 'NIFTY24DEC24500CE',
      instrumentToken: 'N_CE',
      strike: 24500,
      optionSide: 'CE',
      requestedQty: 75,
      filledQty: 75,
      openQty: 75,
      avgEntryPrice: 40,
      initialSlPrice: 20,
      activeSlPrice: 20,
      costStopActivationPrice: 80,
      costStopActivated: false,
      costStopActivatedAt: null,
      targetPrice: 120,
      exitPrice: null,
      exitReason: null,
      brokerageAndCharges: 0,
      realizedPnl: 0,
      status: 'OPEN',
      openedAt: new Date().toISOString(),
      closedAt: null,
      updatedAt: new Date().toISOString(),
    });

    await engine.emergencyStopAll();
    const cfg = await repo.getConfig();
    expect(cfg.engineEnabled).toBe(false);
    const closed = await repo.getAllPositions();
    expect(closed[0].exitReason).toBe('EMERGENCY_EXIT');
    expect(closed[0].openQty).toBe(0);
  });

  it('recovers MONITORING_CE_PE cleanly across restart without invalid transition and restores option subscriptions', async () => {
    const repo = new InMemoryZeroHeroRepository();
    const broker = new MockFourAccountBroker();
    const resolver = new ExpiryResolver({
      getUpcomingExpiries: async (index) => [
        {
          index,
          exchange: index === 'SENSEX' ? 'BFO' : 'NFO',
          expiryDate: '2026-12-24',
          lotSize: index === 'NIFTY' ? 65 : 20,
          tickSize: 0.05,
          strikeInterval: index === 'NIFTY' ? 50 : 100,
          source: 'ZEBU_SEARCH_SCRIP',
        },
      ],
    });

    const engine1 = new ZeroHeroEngine({ repo, expiryResolver: resolver, broker });
    await engine1.evaluateExpiryForDate('SENSEX', '2026-12-24');
    const observedAt = new Date('2026-12-24T14:29:05+05:30');
    const quotes: OptionContractQuote[] = [
      {
        index: 'SENSEX',
        expiryDate: '2026-12-24',
        exchange: 'BFO',
        contract: 'SENSEX26D2482700CE',
        token: 'S_CE',
        strike: 82700,
        side: 'CE',
        ltp: 60,
        lotSize: 20,
        tickSize: 0.05,
        timestampMs: observedAt.getTime(),
        source: 'ZEBU_GETQUOTES_LIVE',
      },
      {
        index: 'SENSEX',
        expiryDate: '2026-12-24',
        exchange: 'BFO',
        contract: 'SENSEX26D2482100PE',
        token: 'S_PE',
        strike: 82100,
        side: 'PE',
        ltp: 60,
        lotSize: 20,
        tickSize: 0.05,
        timestampMs: observedAt.getTime(),
        source: 'ZEBU_GETQUOTES_LIVE',
      },
    ];
    const firstCap = await engine1.capture1430References({
      index: 'SENSEX',
      underlyingSpot: 82400,
      chainQuotes: quotes,
      observedAt,
    });
    expect(firstCap.ok).toBe(true);

    // Simulated restart during MONITORING_CE_PE
    const engine2 = new ZeroHeroEngine({ repo, expiryResolver: resolver, broker });
    await engine2.initializeAndRecover();
    const subs = await engine2.getOptionSubscriptionsToRestore();
    expect(subs.map((s) => s.token).sort()).toEqual(['S_CE', 'S_PE']);

    // Scheduler re-firing 14:29 after restart must NOT throw invalid transition
    const secondCap = await engine2.capture1430References({
      index: 'SENSEX',
      underlyingSpot: 82400,
      chainQuotes: quotes,
      observedAt: new Date('2026-12-24T14:32:00+05:30'),
    });
    expect(secondCap.ok).toBe(true);
    expect(secondCap.record?.ceToken).toBe('S_CE');
  });

  it('flushes rolled-over 1m option candles via server clock even if next-minute tick pauses', () => {
    const completed: OptionCandle[] = [];
    const feed = new ZebuMarketDataFeed({
      onSpotTick: () => {},
      onSpotCandle: () => {},
      onOptionTick: () => {},
      onOptionCandleComplete: (c) => completed.push(c),
      onFeedStatusChange: () => {},
    });

    feed.subscribeOption({
      index: 'SENSEX',
      exchange: 'BFO',
      token: 'S_CE',
      contract: 'SENSEX26D2482700CE',
      side: 'CE',
    });

    // Inject internal tick via handleTickMessage behavior using updateOptionCandle via private call helper
    const baseMs = Math.floor(Date.now() / 60_000) * 60_000;
    const minSec = Math.floor(baseMs / 1000);
    (feed as unknown as {
      updateOptionCandle: (k: string, m: unknown, ms: number, ltp: number) => void;
    }).updateOptionCandle(
      'BFO|S_CE',
      { index: 'SENSEX', exchange: 'BFO', token: 'S_CE', contract: 'SENSEX26D2482700CE', side: 'CE' },
      minSec,
      106
    );

    feed.flushRolledOverCandles(baseMs + 60_000);
    expect(completed).toHaveLength(1);
    expect(completed[0].time).toBe(minSec);
    expect(completed[0].close).toBe(106);
  });
});
