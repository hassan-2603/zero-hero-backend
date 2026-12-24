import {
  AccountOrderRateLimiter,
  roundToTick,
  sliceUnderFreezeQty,
} from '../../zebu/orderRateLimiter.js';
import type { AccountExecutionLocks } from './executionLocks.js';
import { computeRiskLevels } from './riskManager.js';
import type { IZeroHeroRepository } from './zeroHeroRepository.js';
import type {
  AccountExecutionRecord,
  BrokerOpenOrderSnapshot,
  ExecutionMode,
  IBrokerExecutionAdapter,
  ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

export interface SlOrderManagerOptions {
  rateLimiter: AccountOrderRateLimiter;
  locks: AccountExecutionLocks;
  repo: IZeroHeroRepository;
  pollIntervalMs?: number; // default 200ms for breakeven cancel verification
}

export function isOrderPending(order: BrokerOpenOrderSnapshot): boolean {
  return order.status === 'OPEN' || order.status === 'PENDING' || order.status === 'PARTIAL';
}

export function isSlSellOrder(order: BrokerOpenOrderSnapshot, contract: string): boolean {
  return (
    order.contract === contract &&
    order.side === 'SELL' &&
    order.orderType === 'SL-LMT'
  );
}

/**
 * Computes Initial -50% SL-LMT pricing (inner 5-point buffer, rounded to tickSize):
 * - Trigger = roundToTick(avgEntry * 0.50)
 * - Limit = max(tickSize, Trigger - 5.00)
 */
export function computeInitialSlLmtPrices(avgEntry: number, tickSize = 0.05): {
  triggerPrice: number;
  limitPrice: number;
} {
  const triggerPrice = roundToTick(avgEntry * 0.5, tickSize);
  const limitPrice = roundToTick(Math.max(tickSize, triggerPrice - 5.0), tickSize);
  return { triggerPrice, limitPrice };
}

/**
 * Computes Breakeven (2x) SL-LMT pricing (outer 5-point buffer, rounded to tickSize):
 * - Limit = roundToTick(avgEntry)
 * - Trigger = Limit + 5.00
 */
export function computeBreakevenSlLmtPrices(avgEntry: number, tickSize = 0.05): {
  triggerPrice: number;
  limitPrice: number;
} {
  const limitPrice = roundToTick(avgEntry, tickSize);
  const triggerPrice = roundToTick(limitPrice + 5.0, tickSize);
  return { triggerPrice, limitPrice };
}

/**
 * Production Exchange SL-LMT & 2x Breakeven Swap Manager for Zebu MYNT.
 * - Strict Pre-SL rule: never places SL while ANY BUY order for the contract is OPEN/PENDING/PARTIAL.
 * - One-time initial SL placement with manual-cancel non-interference.
 * - Clean Cancel-Old-First -> Verify-Position -> Place-New 2x Breakeven swap (ZERO ModifyOrder).
 */
export class SlOrderManager {
  private readonly inFlightBreakeven = new Set<number>();
  private readonly pollIntervalMs: number;

  constructor(private readonly opts: SlOrderManagerOptions) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 200;
  }

  /**
   * Computes exact weighted average buy price from Zebu PositionBook (`dayBuyAvgPrice`)
   * or falls back to Zebu TradeBook BUY executions.
   */
  async resolveWeightedAvgBuyPrice(
    broker: IBrokerExecutionAdapter,
    accountSlot: ZeroHeroPositionRecord['accountSlot'],
    contract: string,
    fallbackAvg: number
  ): Promise<{ avgBuyPrice: number; liveNetQty: number }> {
    const positions = await broker.getOpenPositions(accountSlot);
    const bp = positions.find((p) => p.contract === contract);
    const liveNetQty = bp ? bp.netQty : 0;

    if (bp?.dayBuyAvgPrice && bp.dayBuyAvgPrice > 0) {
      return { avgBuyPrice: bp.dayBuyAvgPrice, liveNetQty };
    }

    if (broker.getTradeBook) {
      const trades = await broker.getTradeBook(accountSlot);
      const buyTrades = trades.filter(
        (t) => t.contract === contract && t.side === 'BUY' && t.quantity > 0 && t.price > 0
      );
      if (buyTrades.length > 0) {
        const totalQty = buyTrades.reduce((s, t) => s + t.quantity, 0);
        const totalVal = buyTrades.reduce((s, t) => s + t.quantity * t.price, 0);
        if (totalQty > 0) {
          return { avgBuyPrice: Number((totalVal / totalQty).toFixed(4)), liveNetQty };
        }
      }
    }

    if (bp && bp.avgPrice > 0) {
      return { avgBuyPrice: bp.avgPrice, liveNetQty };
    }

    return { avgBuyPrice: fallbackAvg, liveNetQty };
  }

  /**
   * 1. Strict Pre-SL check: returns true if ANY BUY order for this contract
   *    is still OPEN, PENDING, or PARTIAL in Zebu OrderBook.
   */
  async hasPendingBuyOrders(
    broker: IBrokerExecutionAdapter,
    accountSlot: ZeroHeroPositionRecord['accountSlot'],
    contract: string
  ): Promise<boolean> {
    const orders = await broker.getOpenOrders(accountSlot);
    return orders.some(
      (o) => o.contract === contract && o.side === 'BUY' && isOrderPending(o)
    );
  }

  /**
   * 2. One-Time Initial Exchange SL-LMT Placement (-50%).
   * - Never runs if any BUY is still OPEN/PENDING/PARTIAL.
   * - Never re-places if user manually cancelled prior SL orders on MYNT
   *   (checks priorSlCount > 0 including CANCELLED slices; only tops up if new BUY increased netqty).
   */
  async placeInitialSlIfReady(params: {
    position: ZeroHeroPositionRecord;
    exchange: 'NFO' | 'BFO';
    lotSize: number;
    tickSize: number;
    executionMode: ExecutionMode;
    broker: IBrokerExecutionAdapter;
  }): Promise<{
    placed: boolean;
    skippedReason?: string;
    position: ZeroHeroPositionRecord;
    executions: Array<Omit<AccountExecutionRecord, 'id'>>;
  }> {
    const { position, exchange, lotSize, tickSize, executionMode, broker } = params;

    if (position.costStopActivated || position.status === 'CLOSED' || position.status === 'CLOSING') {
      return {
        placed: false,
        skippedReason: 'Position already closed, closing, or at breakeven.',
        position,
        executions: [],
      };
    }

    return this.opts.locks.withExitLock(position.accountSlot, async () => {
      const orders = await broker.getOpenOrders(position.accountSlot);

      // Strict Pre-SL Rule: zero premature SL while any BUY is OPEN/PENDING/PARTIAL
      const pendingBuy = orders.some(
        (o) => o.contract === position.contract && o.side === 'BUY' && isOrderPending(o)
      );
      if (pendingBuy) {
        return {
          placed: false,
          skippedReason: 'PRE_SL_BLOCKED: BUY order still OPEN/PENDING/PARTIAL in OrderBook.',
          position,
          executions: [],
        };
      }

      const { avgBuyPrice, liveNetQty } = await this.resolveWeightedAvgBuyPrice(
        broker,
        position.accountSlot,
        position.contract,
        position.avgEntryPrice
      );

      if (liveNetQty <= 0) {
        return {
          placed: false,
          skippedReason: 'Live PositionBook netqty <= 0; skipping initial SL.',
          position,
          executions: [],
        };
      }

      // Strict One-Time Rule (Manual-Cancel Non-Interference)
      // Count ALL prior SL-LMT orders for this contract including CANCELLED slices
      const priorSlOrders = orders.filter((o) => isSlSellOrder(o, position.contract));
      const priorSlCount = priorSlOrders.length;
      const previousSlQty = position.initialSlQty ?? 0;

      if ((position.initialSlPlaced || priorSlCount > 0) && liveNetQty <= previousSlQty) {
        return {
          placed: false,
          skippedReason:
            'ONE_TIME_SL_GUARD: Prior SL-LMT already placed (or manually cancelled on MYNT) and netqty did not increase.',
          position,
          executions: [],
        };
      }

      const qtyToCover =
        position.initialSlPlaced || priorSlCount > 0
          ? Math.max(0, liveNetQty - previousSlQty)
          : liveNetQty;

      if (qtyToCover <= 0) {
        return {
          placed: false,
          skippedReason: 'No additional quantity to cover with SL-LMT.',
          position,
          executions: [],
        };
      }

      const { triggerPrice, limitPrice } = computeInitialSlLmtPrices(avgBuyPrice, tickSize);
      const levels = computeRiskLevels(avgBuyPrice, false);
      const slices = sliceUnderFreezeQty({ totalQty: qtyToCover, lotSize, exchange });
      const nowIso = new Date().toISOString();
      const executions: Array<Omit<AccountExecutionRecord, 'id'>> = [];

      for (let i = 0; i < slices.length; i += 1) {
        const sliceQty = slices[i];
        const intentId = `ZH-INIT-SL:${position.index}:${position.expiryDate}:ACC${position.accountSlot}:P${position.id}:Q${liveNetQty}:S${i + 1}`;
        const res = await this.opts.rateLimiter.schedule(position.accountSlot, () =>
          broker.placeOrder({
            accountSlot: position.accountSlot,
            clientIntentId: intentId,
            exchange,
            contract: position.contract,
            token: position.instrumentToken,
            side: 'SELL',
            quantity: sliceQty,
            policy: 'LIMIT_BUFFER',
            orderType: 'SL-LMT',
            triggerPrice,
            limitPrice,
          })
        );

        const exec: Omit<AccountExecutionRecord, 'id'> = {
          sessionId: position.sessionId,
          signalId: position.signalId,
          positionId: position.id,
          accountSlot: position.accountSlot,
          index: position.index,
          executionMode,
          intentId,
          purpose: 'INITIAL_SL',
          side: 'SELL',
          contract: position.contract,
          requestedQty: sliceQty,
          filledQty: res.filledQty,
          avgFillPrice: res.avgFillPrice,
          brokerOrderId: res.brokerOrderId,
          orderStatus: res.status,
          rejectionReason: res.rejectionReason,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await this.opts.repo.saveExecutionIdempotent(exec);
        executions.push(exec);
      }

      const updatedPos: ZeroHeroPositionRecord = {
        ...position,
        avgEntryPrice: avgBuyPrice,
        filledQty: Math.max(position.filledQty, liveNetQty),
        openQty: liveNetQty,
        initialSlPrice: triggerPrice,
        activeSlPrice: triggerPrice,
        costStopActivationPrice: levels.costStopActivationPrice,
        targetPrice: levels.targetPrice,
        initialSlPlaced: true,
        initialSlQty: liveNetQty,
        updatedAt: nowIso,
      };
      await this.opts.repo.upsertPosition(updatedPos);

      return {
        placed: true,
        position: updatedPos,
        executions,
      };
    });
  }

  /**
   * 3. Clean Breakeven Swap at 2x Entry (Cancel-Old-First -> Verify Position -> Place-New).
   * ZERO ModifyOrder calls.
   */
  async executeBreakevenSwap(params: {
    position: ZeroHeroPositionRecord;
    exchange: 'NFO' | 'BFO';
    lotSize: number;
    tickSize: number;
    executionMode: ExecutionMode;
    broker: IBrokerExecutionAdapter;
    nowIso?: string;
  }): Promise<{
    swapped: boolean;
    skippedReason?: string;
    cancelledOldSlCount: number;
    placedBeSlices: number;
    position: ZeroHeroPositionRecord;
    executions: Array<Omit<AccountExecutionRecord, 'id'>>;
  }> {
    const { position, exchange, lotSize, tickSize, executionMode, broker } = params;
    const nowIso = params.nowIso ?? new Date().toISOString();

    // Synchronous re-entrancy & one-time guard BEFORE ANY await
    if (position.costStopActivated || this.inFlightBreakeven.has(position.id)) {
      return {
        swapped: false,
        skippedReason: 'Breakeven already activated or swap already in flight.',
        cancelledOldSlCount: 0,
        placedBeSlices: 0,
        position,
        executions: [],
      };
    }

    // Step 1: Lock state synchronously before any await
    this.inFlightBreakeven.add(position.id);
    const { triggerPrice, limitPrice } = computeBreakevenSlLmtPrices(
      position.avgEntryPrice,
      tickSize
    );
    const lockedPos: ZeroHeroPositionRecord = {
      ...position,
      costStopActivated: true,
      costStopActivatedAt: nowIso,
      activeSlPrice: limitPrice,
      status: 'COST_STOP_ACTIVE',
      updatedAt: nowIso,
    };

    try {
      // Persist immediately to PostgreSQL so restarts or reconciliation never revert to -50%
      await this.opts.repo.upsertPosition(lockedPos);

      // Step 2: Hold per-account exit lock throughout the entire swap
      return await this.opts.locks.withExitLock(position.accountSlot, async () => {
        // Step A: Cancel ALL earlier -50% SL-LMT orders and re-poll up to 3x (200ms apart) until 0 remain
        let cancelledOldSlCount = 0;
        const initialOrders = await broker.getOpenOrders(position.accountSlot);
        const oldSlOrders = initialOrders.filter(
          (o) => isSlSellOrder(o, position.contract) && isOrderPending(o)
        );

        for (const oldSl of oldSlOrders) {
          await this.opts.rateLimiter.schedule(position.accountSlot, () =>
            broker.cancelOrder(position.accountSlot, oldSl.brokerOrderId)
          );
          cancelledOldSlCount += 1;
        }

        let remainingOldSl = oldSlOrders.length;
        for (let attempt = 0; attempt < 3 && remainingOldSl > 0; attempt += 1) {
          if (this.pollIntervalMs > 0) {
            await new Promise((r) => setTimeout(r, this.pollIntervalMs));
          }
          const polled = await broker.getOpenOrders(position.accountSlot);
          const stillPending = polled.filter(
            (o) => isSlSellOrder(o, position.contract) && isOrderPending(o)
          );
          remainingOldSl = stillPending.length;
          if (remainingOldSl > 0) {
            for (const o of stillPending) {
              await this.opts.rateLimiter.schedule(position.accountSlot, () =>
                broker.cancelOrder(position.accountSlot, o.brokerOrderId)
              );
            }
          }
        }

        if (remainingOldSl > 0) {
          return {
            swapped: false,
            skippedReason: `ABORTED_BE_PLACEMENT: ${remainingOldSl} old SL-LMT order(s) still pending after 3 cancellation polls.`,
            cancelledOldSlCount,
            placedBeSlices: 0,
            position: lockedPos,
            executions: [],
          };
        }

        // Step B: Verify live PositionBook netqty — if <= 0 (already exited manually), send ZERO orders
        const brokerPositions = await broker.getOpenPositions(position.accountSlot);
        const bp = brokerPositions.find((p) => p.contract === position.contract);
        const liveNetQty = bp ? bp.netQty : 0;

        if (liveNetQty <= 0) {
          return {
            swapped: false,
            skippedReason: 'PositionBook netqty <= 0 during breakeven swap; sending zero orders.',
            cancelledOldSlCount,
            placedBeSlices: 0,
            position: lockedPos,
            executions: [],
          };
        }

        // Step C: Place fresh Breakeven SL-LMT orders ONCE (outer 5-point buffer, freeze-sliced, rate-limited)
        const slices = sliceUnderFreezeQty({ totalQty: liveNetQty, lotSize, exchange });
        const executions: Array<Omit<AccountExecutionRecord, 'id'>> = [];

        for (let i = 0; i < slices.length; i += 1) {
          const sliceQty = slices[i];
          const intentId = `ZH-BE-SL:${position.index}:${position.expiryDate}:ACC${position.accountSlot}:P${position.id}:S${i + 1}`;
          const res = await this.opts.rateLimiter.schedule(position.accountSlot, () =>
            broker.placeOrder({
              accountSlot: position.accountSlot,
              clientIntentId: intentId,
              exchange,
              contract: position.contract,
              token: position.instrumentToken,
              side: 'SELL',
              quantity: sliceQty,
              policy: 'LIMIT_BUFFER',
              orderType: 'SL-LMT',
              triggerPrice,
              limitPrice,
            })
          );

          const exec: Omit<AccountExecutionRecord, 'id'> = {
            sessionId: position.sessionId,
            signalId: position.signalId,
            positionId: position.id,
            accountSlot: position.accountSlot,
            index: position.index,
            executionMode,
            intentId,
            purpose: 'BREAKEVEN_SL',
            side: 'SELL',
            contract: position.contract,
            requestedQty: sliceQty,
            filledQty: res.filledQty,
            avgFillPrice: res.avgFillPrice,
            brokerOrderId: res.brokerOrderId,
            orderStatus: res.status,
            rejectionReason: res.rejectionReason,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await this.opts.repo.saveExecutionIdempotent(exec);
          executions.push(exec);
        }

        return {
          swapped: true,
          cancelledOldSlCount,
          placedBeSlices: slices.length,
          position: lockedPos,
          executions,
        };
      });
    } finally {
      this.inFlightBreakeven.delete(position.id);
    }
  }
}
