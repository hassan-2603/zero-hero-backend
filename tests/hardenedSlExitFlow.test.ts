import { describe, expect, it } from 'vitest';
import { AccountExecutionLocks } from '../src/services/strategies/zeroHero/executionLocks.js';
import {
  computeMarketableExitLimitPrice,
  ExitManager,
} from '../src/services/strategies/zeroHero/exitManager.js';
import { ExpiryResolver } from '../src/services/strategies/zeroHero/expiryResolver.js';
import { ReconciliationService } from '../src/services/strategies/zeroHero/reconciliationService.js';
import {
  computeBreakevenSlLmtPrices,
  computeInitialSlLmtPrices,
  SlOrderManager,
} from '../src/services/strategies/zeroHero/slOrderManager.js';
import { ZeroHeroEngine } from '../src/services/strategies/zeroHero/zeroHeroEngine.js';
import { InMemoryZeroHeroRepository } from '../src/services/strategies/zeroHero/zeroHeroRepository.js';
import type {
  AccountSlot,
  BrokerAccountSnapshot,
  BrokerOpenOrderSnapshot,
  BrokerOrderRequest,
  BrokerOrderResponse,
  BrokerPositionSnapshot,
  BrokerTradeSnapshot,
  IBrokerExecutionAdapter,
  ZeroHeroPositionRecord,
} from '../src/services/strategies/zeroHero/zeroHeroTypes.js';
import {
  AccountOrderRateLimiter,
  sliceUnderFreezeQty,
} from '../src/services/zebu/orderRateLimiter.js';

class StatefulMockZebuBroker implements IBrokerExecutionAdapter {
  accounts: BrokerAccountSnapshot[] = [
    { accountSlot: 1, connected: true, executionEnabled: true, availableMargin: 500_000, maskedClientId: 'ZB**01' },
    { accountSlot: 2, connected: true, executionEnabled: true, availableMargin: 500_000, maskedClientId: 'ZB**02' },
    { accountSlot: 3, connected: false, executionEnabled: false, availableMargin: 0, maskedClientId: null },
    { accountSlot: 4, connected: false, executionEnabled: false, availableMargin: 0, maskedClientId: null },
  ];
  orders = new Map<AccountSlot, BrokerOpenOrderSnapshot[]>();
  positions = new Map<AccountSlot, BrokerPositionSnapshot[]>();
  trades = new Map<AccountSlot, BrokerTradeSnapshot[]>();
  placedRequests: BrokerOrderRequest[] = [];
  cancelledIds: string[] = [];
  failNextSellAttempts = 0;

  async getAccountSnapshots(): Promise<BrokerAccountSnapshot[]> {
    return this.accounts;
  }

  async getOpenOrders(slot: AccountSlot): Promise<BrokerOpenOrderSnapshot[]> {
    return [...(this.orders.get(slot) ?? [])];
  }

  async getOpenPositions(slot: AccountSlot): Promise<BrokerPositionSnapshot[]> {
    return [...(this.positions.get(slot) ?? [])];
  }

  async getTradeBook(slot: AccountSlot): Promise<BrokerTradeSnapshot[]> {
    return [...(this.trades.get(slot) ?? [])];
  }

  async cancelOrder(slot: AccountSlot, brokerOrderId: string): Promise<{ cancelled: boolean }> {
    this.cancelledIds.push(brokerOrderId);
    const list = this.orders.get(slot) ?? [];
    for (const o of list) {
      if (o.brokerOrderId === brokerOrderId) {
        o.status = 'CANCELLED';
      }
    }
    return { cancelled: true };
  }

  async getOrderStatus(): Promise<BrokerOpenOrderSnapshot | null> {
    return null;
  }

  async placeOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    this.placedRequests.push(req);

    if (req.side === 'SELL' && req.orderType === 'LMT' && this.failNextSellAttempts > 0) {
      this.failNextSellAttempts -= 1;
      throw new Error('Transient Zebu network timeout');
    }

    const oid = `ZB-${req.accountSlot}-${this.placedRequests.length}`;
    const list = this.orders.get(req.accountSlot) ?? [];

    if (req.orderType === 'SL-LMT') {
      list.push({
        accountSlot: req.accountSlot,
        brokerOrderId: oid,
        contract: req.contract,
        side: 'SELL',
        orderType: 'SL-LMT',
        limitPrice: req.limitPrice ?? null,
        triggerPrice: req.triggerPrice ?? null,
        requestedQty: req.quantity,
        filledQty: 0,
        avgFillPrice: null,
        status: 'PENDING',
      });
      this.orders.set(req.accountSlot, list);
      return {
        accepted: true,
        brokerOrderId: oid,
        status: 'PENDING',
        filledQty: 0,
        avgFillPrice: null,
        rejectionReason: null,
      };
    }

    // Immediate fill for marketable LMT SELL exit
    const posList = this.positions.get(req.accountSlot) ?? [];
    const bp = posList.find((p) => p.contract === req.contract);
    if (bp && req.side === 'SELL') {
      bp.netQty = Math.max(0, bp.netQty - req.quantity);
    }
    return {
      accepted: true,
      brokerOrderId: oid,
      status: 'COMPLETE',
      filledQty: req.quantity,
      avgFillPrice: req.limitPrice ?? req.referencePrice ?? 40,
      rejectionReason: null,
    };
  }
}

function makeOpenPos(overrides?: Partial<ZeroHeroPositionRecord>): ZeroHeroPositionRecord {
  return {
    id: 1,
    sessionId: 1,
    signalId: 1,
    index: 'NIFTY',
    expiryDate: '2026-12-24',
    accountSlot: 1,
    contract: 'NIFTY24DEC24500CE',
    instrumentToken: 'N_CE',
    strike: 24500,
    optionSide: 'CE',
    requestedQty: 150,
    filledQty: 150,
    openQty: 150,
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
    initialSlPlaced: false,
    initialSlQty: 0,
    strikeRole: 'OTM',
    openedAt: '2026-12-24T09:10:00Z',
    closedAt: null,
    updatedAt: '2026-12-24T09:10:00Z',
    ...overrides,
  };
}

describe('Hardened SL-LMT, Breakeven Swap, Exit Flow & Reconciliation', () => {
  it('computes exact inner/outer 5-point SL buffers, marketable exit limit, and freeze-qty slices', () => {
    // Initial SL (-50%): Trigger = 20.00, Limit = 15.00
    expect(computeInitialSlLmtPrices(40, 0.05)).toEqual({ triggerPrice: 20, limitPrice: 15 });
    // Low premium clamp to tickSize (0.05)
    expect(computeInitialSlLmtPrices(8, 0.05)).toEqual({ triggerPrice: 4, limitPrice: 0.05 });

    // Breakeven SL (2x): Limit = 40.00, Trigger = 45.00
    expect(computeBreakevenSlLmtPrices(40, 0.05)).toEqual({ triggerPrice: 45, limitPrice: 40 });

    // Marketable LIMIT SELL: floorToTick(120 * 0.85) = 102.00
    expect(computeMarketableExitLimitPrice(120, 0.05)).toBe(102);

    // Freeze qty slicing: NFO NIFTY 1755 (lot 75 -> max 1725), BFO SENSEX 1000 (lot 20 -> max 1000)
    expect(sliceUnderFreezeQty({ totalQty: 3600, lotSize: 75, exchange: 'NFO' })).toEqual([
      1725, 1725, 150,
    ]);
    expect(sliceUnderFreezeQty({ totalQty: 2200, lotSize: 20, exchange: 'BFO' })).toEqual([
      1000, 1000, 200,
    ]);
  });

  it('enforces Strict Pre-SL Rule and One-Time Manual-Cancel Non-Interference', async () => {
    const repo = new InMemoryZeroHeroRepository();
    const locks = new AccountExecutionLocks();
    const rateLimiter = new AccountOrderRateLimiter(0);
    const slManager = new SlOrderManager({ rateLimiter, locks, repo, pollIntervalMs: 0 });
    const broker = new StatefulMockZebuBroker();

    broker.positions.set(1, [
      {
        accountSlot: 1,
        contract: 'NIFTY24DEC24500CE',
        token: 'N_CE',
        netQty: 150,
        avgPrice: 40,
        dayBuyAvgPrice: 42.5,
      },
    ]);
    // Pending BUY still OPEN in OrderBook -> MUST NOT place SL!
    broker.orders.set(1, [
      {
        accountSlot: 1,
        brokerOrderId: 'BUY-1',
        contract: 'NIFTY24DEC24500CE',
        side: 'BUY',
        orderType: 'LMT',
        requestedQty: 150,
        filledQty: 75,
        avgFillPrice: 42.5,
        status: 'PARTIAL',
      },
    ]);

    const pos = await repo.upsertPosition(makeOpenPos());
    const blocked = await slManager.placeInitialSlIfReady({
      position: pos,
      exchange: 'NFO',
      lotSize: 75,
      tickSize: 0.05,
      executionMode: 'LIVE_AUTO',
      broker,
    });
    expect(blocked.placed).toBe(false);
    expect(blocked.skippedReason).toContain('PRE_SL_BLOCKED');
    expect(broker.placedRequests).toHaveLength(0);

    // Now BUY is COMPLETE -> places ONE-TIME SL-LMT using dayBuyAvgPrice (42.5 -> Trigger 21.25, Limit 16.25)
    broker.orders.get(1)![0].status = 'COMPLETE';
    const placed = await slManager.placeInitialSlIfReady({
      position: pos,
      exchange: 'NFO',
      lotSize: 75,
      tickSize: 0.05,
      executionMode: 'LIVE_AUTO',
      broker,
    });
    expect(placed.placed).toBe(true);
    expect(broker.placedRequests).toHaveLength(1);
    expect(broker.placedRequests[0].orderType).toBe('SL-LMT');
    expect(broker.placedRequests[0].triggerPrice).toBe(21.25);
    expect(broker.placedRequests[0].limitPrice).toBe(16.25);

    // User manually cancels SL on Zebu MYNT -> NEVER re-places SL!
    const slOrd = broker.orders.get(1)!.find((o) => o.orderType === 'SL-LMT')!;
    slOrd.status = 'CANCELLED';

    const recheck = await slManager.placeInitialSlIfReady({
      position: placed.position,
      exchange: 'NFO',
      lotSize: 75,
      tickSize: 0.05,
      executionMode: 'LIVE_AUTO',
      broker,
    });
    expect(recheck.placed).toBe(false);
    expect(recheck.skippedReason).toContain('ONE_TIME_SL_GUARD');
    expect(broker.placedRequests).toHaveLength(1);
  });

  it('performs clean 2x Breakeven swap (Cancel-Old-First -> Place-New, ZERO ModifyOrder, one-time under concurrent ticks)', async () => {
    const repo = new InMemoryZeroHeroRepository();
    const locks = new AccountExecutionLocks();
    const rateLimiter = new AccountOrderRateLimiter(0);
    const slManager = new SlOrderManager({ rateLimiter, locks, repo, pollIntervalMs: 0 });
    const broker = new StatefulMockZebuBroker();

    broker.positions.set(1, [
      { accountSlot: 1, contract: 'NIFTY24DEC24500CE', token: 'N_CE', netQty: 150, avgPrice: 40 },
    ]);
    broker.orders.set(1, [
      {
        accountSlot: 1,
        brokerOrderId: 'OLD-SL-1',
        contract: 'NIFTY24DEC24500CE',
        side: 'SELL',
        orderType: 'SL-LMT',
        triggerPrice: 20,
        limitPrice: 15,
        requestedQty: 150,
        filledQty: 0,
        avgFillPrice: null,
        status: 'PENDING',
      },
    ]);

    const pos = await repo.upsertPosition(makeOpenPos({ initialSlPlaced: true, initialSlQty: 150 }));

    // Fire 3 concurrent breakeven swaps (simulating rapid tick flood at >= 2x)
    const [r1, r2, r3] = await Promise.all([
      slManager.executeBreakevenSwap({
        position: pos,
        exchange: 'NFO',
        lotSize: 75,
        tickSize: 0.05,
        executionMode: 'LIVE_AUTO',
        broker,
      }),
      slManager.executeBreakevenSwap({
        position: pos,
        exchange: 'NFO',
        lotSize: 75,
        tickSize: 0.05,
        executionMode: 'LIVE_AUTO',
        broker,
      }),
      slManager.executeBreakevenSwap({
        position: pos,
        exchange: 'NFO',
        lotSize: 75,
        tickSize: 0.05,
        executionMode: 'LIVE_AUTO',
        broker,
      }),
    ]);

    const swappedCount = [r1, r2, r3].filter((r) => r.swapped).length;
    expect(swappedCount).toBe(1);
    expect(broker.cancelledIds).toEqual(['OLD-SL-1']);
    expect(broker.placedRequests).toHaveLength(1);
    expect(broker.placedRequests[0].orderType).toBe('SL-LMT');
    expect(broker.placedRequests[0].limitPrice).toBe(40);
    expect(broker.placedRequests[0].triggerPrice).toBe(45);
  });

  it('executes hardened exit: cancels SL & pending BUY first, uses marketable LIMIT SELL with 3x retry, and sends ZERO sell if already closed', async () => {
    const repo = new InMemoryZeroHeroRepository();
    const locks = new AccountExecutionLocks();
    const rateLimiter = new AccountOrderRateLimiter(0);
    const exitManager = new ExitManager({
      locks,
      rateLimiter,
      repo,
      cancelPollMs: 0,
      retryBackoffMs: 0,
      confirmPollMs: 0,
    });
    const broker = new StatefulMockZebuBroker();
    broker.failNextSellAttempts = 2; // Fails twice, succeeds on 3rd retry

    broker.positions.set(1, [
      { accountSlot: 1, contract: 'NIFTY24DEC24500CE', token: 'N_CE', netQty: 150, avgPrice: 40 },
    ]);
    broker.orders.set(1, [
      {
        accountSlot: 1,
        brokerOrderId: 'SL-RESTING',
        contract: 'NIFTY24DEC24500CE',
        side: 'SELL',
        orderType: 'SL-LMT',
        requestedQty: 150,
        filledQty: 0,
        avgFillPrice: null,
        status: 'PENDING',
      },
      {
        accountSlot: 1,
        brokerOrderId: 'BUY-LEFTOVER',
        contract: 'NIFTY24DEC24500CE',
        side: 'BUY',
        orderType: 'LMT',
        requestedQty: 75,
        filledQty: 0,
        avgFillPrice: null,
        status: 'OPEN',
      },
    ]);

    const pos = await repo.upsertPosition(makeOpenPos());
    const res = await exitManager.executeExitForPosition({
      position: pos,
      exchange: 'NFO',
      exitReason: 'TARGET',
      executionMode: 'LIVE_AUTO',
      policy: 'MARKET',
      broker,
      lotSize: 75,
      tickSize: 0.05,
      referencePrice: 120,
    });

    expect(broker.cancelledIds).toEqual(['SL-RESTING', 'BUY-LEFTOVER']);
    expect(res.position.status).toBe('CLOSED');
    expect(res.position.openQty).toBe(0);
    // Placed marketable LMT (120 * 0.85 = 102), NOT pure MKT
    const lastReq = broker.placedRequests[broker.placedRequests.length - 1];
    expect(lastReq.orderType).toBe('LMT');
    expect(lastReq.limitPrice).toBe(102);

    // Now test already-closed PositionBook -> sends ZERO duplicate SELL orders
    broker.placedRequests = [];
    broker.positions.set(1, [
      { accountSlot: 1, contract: 'NIFTY24DEC24500CE', token: 'N_CE', netQty: 0, avgPrice: 40, daySellAvgPrice: 55 },
    ]);
    const pos2 = await repo.upsertPosition(makeOpenPos({ id: 2, sessionId: 2 }));
    const zeroSellRes = await exitManager.executeExitForPosition({
      position: pos2,
      exchange: 'NFO',
      exitReason: 'TIME_EXIT_15_15',
      executionMode: 'LIVE_AUTO',
      policy: 'MARKET',
      broker,
      lotSize: 75,
      tickSize: 0.05,
      referencePrice: 55,
    });
    expect(zeroSellRes.zeroSellSentAlreadyClosed).toBe(true);
    expect(broker.placedRequests).toHaveLength(0);
    expect(zeroSellRes.position.exitReason).toBe('MANUAL_BROKER_EXIT');
    expect(zeroSellRes.position.exitPrice).toBe(55);
  });

  it('pauses reconciliation during CLOSING/locks and records MANUAL_BROKER_EXIT at real TradeBook price', async () => {
    const locks = new AccountExecutionLocks();
    const recon = new ReconciliationService(locks);
    const broker = new StatefulMockZebuBroker();

    // Case 1: CLOSING position is skipped
    const closingPos = makeOpenPos({ status: 'CLOSING' });
    const skipRes = await recon.reconcileAllAccounts({ persistedPositions: [closingPos], broker });
    expect(skipRes.accountReports[0].skippedDueToActiveLock).toBe(true);

    // Case 2: netqty <= 0 with no filled SL-LMT -> MANUAL_BROKER_EXIT at real TradeBook price
    broker.positions.set(1, [
      { accountSlot: 1, contract: 'NIFTY24DEC24500CE', token: 'N_CE', netQty: 0, avgPrice: 40 },
    ]);
    broker.orders.set(1, []); // No filled SL-LMT
    broker.trades.set(1, [
      {
        accountSlot: 1,
        brokerOrderId: 'MAN-SELL-1',
        contract: 'NIFTY24DEC24500CE',
        side: 'SELL',
        quantity: 150,
        price: 68.5,
      },
    ]);

    const openPos = makeOpenPos();
    const manRes = await recon.reconcileAllAccounts({ persistedPositions: [openPos], broker });
    const updated = manRes.accountReports[0].updatedPositions[0];
    expect(updated.status).toBe('CLOSED');
    expect(updated.exitReason).toBe('MANUAL_BROKER_EXIT');
    expect(updated.exitPrice).toBe(68.5);
    expect(broker.placedRequests).toHaveLength(0);
  });

  it('cascades ATM-Leads-OTM within same account only, while OTM never touches ATM', async () => {
    const repo = new InMemoryZeroHeroRepository();
    const broker = new StatefulMockZebuBroker();
    const resolver = new ExpiryResolver({ getUpcomingExpiries: async () => [] });
    const engine = new ZeroHeroEngine({
      repo,
      expiryResolver: resolver,
      broker,
      rateLimitMinIntervalMs: 0,
      pollIntervalMs: 0,
    });

    // Account 1 has ATM + OTM; Account 2 has OTM
    broker.positions.set(1, [
      { accountSlot: 1, contract: 'NIFTY_ATM_CE', token: 'T_ATM', netQty: 75, avgPrice: 40 },
      { accountSlot: 1, contract: 'NIFTY_OTM_CE', token: 'T_OTM', netQty: 75, avgPrice: 20 },
    ]);
    broker.positions.set(2, [
      { accountSlot: 2, contract: 'NIFTY_OTM_CE', token: 'T_OTM', netQty: 75, avgPrice: 20 },
    ]);

    const atmAcc1 = await repo.upsertPosition(
      makeOpenPos({
        id: 10,
        sessionId: 10,
        accountSlot: 1,
        contract: 'NIFTY_ATM_CE',
        instrumentToken: 'T_ATM',
        avgEntryPrice: 40,
        targetPrice: 120,
        openQty: 75,
        filledQty: 75,
        requestedQty: 75,
        strikeRole: 'ATM',
      })
    );
    const otmAcc1 = await repo.upsertPosition(
      makeOpenPos({
        id: 11,
        sessionId: 11,
        accountSlot: 1,
        contract: 'NIFTY_OTM_CE',
        instrumentToken: 'T_OTM',
        avgEntryPrice: 20,
        targetPrice: 60,
        openQty: 75,
        filledQty: 75,
        requestedQty: 75,
        strikeRole: 'OTM',
      })
    );
    const otmAcc2 = await repo.upsertPosition(
      makeOpenPos({
        id: 12,
        sessionId: 12,
        accountSlot: 2,
        contract: 'NIFTY_OTM_CE',
        instrumentToken: 'T_OTM',
        avgEntryPrice: 20,
        targetPrice: 60,
        openQty: 75,
        filledQty: 75,
        requestedQty: 75,
        strikeRole: 'OTM',
      })
    );

    // ATM hits Target (120) -> cascades to OTM in Account 1 ONLY; Account 2 OTM remains OPEN
    await engine.onOptionTick('T_ATM', 120);

    const all = await repo.getAllPositions();
    expect(all.find((p) => p.id === atmAcc1.id)?.status).toBe('CLOSED');
    expect(all.find((p) => p.id === otmAcc1.id)?.status).toBe('CLOSED');
    expect(all.find((p) => p.id === otmAcc2.id)?.status).toBe('OPEN');
  });
});
