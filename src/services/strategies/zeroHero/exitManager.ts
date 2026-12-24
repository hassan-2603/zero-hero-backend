import {
  AccountOrderRateLimiter,
  floorToTick,
  sliceUnderFreezeQty,
} from '../../zebu/orderRateLimiter.js';
import type { AccountExecutionLocks } from './executionLocks.js';
import { PositionManager } from './positionManager.js';
import { isOrderPending, isSlSellOrder } from './slOrderManager.js';
import type { IZeroHeroRepository } from './zeroHeroRepository.js';
import type {
  AccountExecutionRecord,
  ExecutionMode,
  ExecutionPurpose,
  ExitReason,
  IBrokerExecutionAdapter,
  OrderExecutionPolicy,
  ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

function exitReasonToPurpose(reason: ExitReason): ExecutionPurpose {
  switch (reason) {
    case 'SL':
      return 'SL_EXIT';
    case 'COST_STOP_BE':
      return 'COST_STOP_EXIT';
    case 'TARGET':
      return 'TARGET_EXIT';
    case 'TIME_EXIT_15_15':
      return 'TIME_EXIT';
    case 'EMERGENCY_EXIT':
      return 'EMERGENCY_EXIT';
    case 'MANUAL_EXIT':
    case 'MANUAL_BROKER_EXIT':
      return 'MANUAL_EXIT';
  }
}

export interface ExitManagerOptions {
  locks?: AccountExecutionLocks;
  rateLimiter?: AccountOrderRateLimiter;
  repo?: IZeroHeroRepository;
  cancelPollMs?: number; // default 150ms
  retryBackoffMs?: number; // default 1000ms
  confirmPollMs?: number; // default 250ms
}

export interface ExitDispatchResult {
  position: ZeroHeroPositionRecord;
  execution: Omit<AccountExecutionRecord, 'id'> | null;
  executions: Array<Omit<AccountExecutionRecord, 'id'>>;
  duplicatePrevented: boolean;
  zeroSellSentAlreadyClosed: boolean;
  cancelledPendingCount: number;
  needsEscalation: boolean;
  escalationReason?: string;
}

/**
 * Computes marketable LIMIT SELL price for exits:
 * `max(tickSize, floorToTick(liveLtp * 0.85, tickSize))`
 * Avoids pure MKT orders that BSE/NSE frequently reject on options.
 */
export function computeMarketableExitLimitPrice(liveLtp: number, tickSize = 0.05): number {
  const raw = liveLtp > 0 ? liveLtp * 0.85 : tickSize;
  return Math.max(tickSize, floorToTick(raw, tickSize));
}

/**
 * Hardened Atomic Exit Flow per (strategyId, accountSlot):
 * 1. Acquire per-account withExitLock() (held across all retries & sleeps) and set status = CLOSING.
 * 2. Cancel ALL pending contract orders (both SL-LMT SELL and leftover OPEN/PENDING BUY),
 *    re-verifying up to 3x (150ms apart) until 0 pending orders remain.
 * 3. Verify live PositionBook netqty: if <= 0, send ZERO duplicate SELL orders and record real close.
 * 4. Place freeze-sliced marketable LIMIT SELL (max(tickSize, floorToTick(liveLtp * 0.85)))
 *    at <10 orders/sec with up to 3x retry (1s backoff), then poll PositionBook (3 x 250ms)
 *    to confirm netqty === 0.
 */
export class ExitManager {
  private readonly inflightExitPositions = new Set<number>();
  private readonly positionManager = new PositionManager();
  private readonly rateLimiter: AccountOrderRateLimiter;
  private readonly cancelPollMs: number;
  private readonly retryBackoffMs: number;
  private readonly confirmPollMs: number;

  constructor(private readonly opts: ExitManagerOptions = {}) {
    this.rateLimiter = opts.rateLimiter ?? new AccountOrderRateLimiter(115);
    this.cancelPollMs = opts.cancelPollMs ?? 150;
    this.retryBackoffMs = opts.retryBackoffMs ?? 1000;
    this.confirmPollMs = opts.confirmPollMs ?? 250;
  }

  private async resolveRealBrokerExitPrice(
    broker: IBrokerExecutionAdapter,
    accountSlot: ZeroHeroPositionRecord['accountSlot'],
    contract: string,
    fallbackPrice: number
  ): Promise<number> {
    if (broker.getTradeBook) {
      const trades = await broker.getTradeBook(accountSlot);
      const sells = trades.filter(
        (t) => t.contract === contract && t.side === 'SELL' && t.quantity > 0 && t.price > 0
      );
      if (sells.length > 0) {
        const qty = sells.reduce((s, t) => s + t.quantity, 0);
        const val = sells.reduce((s, t) => s + t.quantity * t.price, 0);
        if (qty > 0) return Number((val / qty).toFixed(4));
      }
    }
    const positions = await broker.getOpenPositions(accountSlot);
    const bp = positions.find((p) => p.contract === contract);
    if (bp?.daySellAvgPrice && bp.daySellAvgPrice > 0) {
      return bp.daySellAvgPrice;
    }
    return fallbackPrice;
  }

  async executeExitForPosition(params: {
    position: ZeroHeroPositionRecord;
    exchange: 'NFO' | 'BFO';
    exitReason: ExitReason;
    executionMode: ExecutionMode;
    policy: OrderExecutionPolicy;
    broker: IBrokerExecutionAdapter;
    lotSize?: number;
    tickSize?: number;
    referencePrice?: number;
    chargesEstimator?: (qty: number, price: number) => number;
  }): Promise<ExitDispatchResult> {
    const {
      position,
      exchange,
      exitReason,
      executionMode,
      broker,
      referencePrice,
      chargesEstimator,
    } = params;
    const lotSize = params.lotSize ?? (exchange === 'BFO' ? 20 : 65);
    const tickSize = params.tickSize ?? 0.05;

    if (position.openQty <= 0 || position.status === 'CLOSED') {
      return {
        position,
        execution: null,
        executions: [],
        duplicatePrevented: true,
        zeroSellSentAlreadyClosed: false,
        cancelledPendingCount: 0,
        needsEscalation: false,
      };
    }

    if (this.inflightExitPositions.has(position.id)) {
      return {
        position,
        execution: null,
        executions: [],
        duplicatePrevented: true,
        zeroSellSentAlreadyClosed: false,
        cancelledPendingCount: 0,
        needsEscalation: false,
      };
    }

    this.inflightExitPositions.add(position.id);

    const runLocked = async (): Promise<ExitDispatchResult> => {
      const nowIso = new Date().toISOString();
      const purpose = exitReasonToPurpose(exitReason);

      // Mark CLOSING so reconciliation skips immediately
      const closingPos: ZeroHeroPositionRecord = {
        ...position,
        status: 'CLOSING',
        updatedAt: nowIso,
      };
      if (this.opts.repo) {
        await this.opts.repo.upsertPosition(closingPos);
      }

      // Step 2: Cancel ALL pending contract orders (both SL-LMT SELL and leftover OPEN/PENDING BUY)
      let cancelledPendingCount = 0;
      const initialOrders = await broker.getOpenOrders(position.accountSlot);
      const pendingOrders = initialOrders.filter(
        (o) => o.contract === position.contract && isOrderPending(o)
      );

      for (const ord of pendingOrders) {
        await this.rateLimiter.schedule(position.accountSlot, () =>
          broker.cancelOrder(position.accountSlot, ord.brokerOrderId)
        );
        cancelledPendingCount += 1;
      }

      let remainingPending = pendingOrders.length;
      for (let attempt = 0; attempt < 3 && remainingPending > 0; attempt += 1) {
        if (this.cancelPollMs > 0) {
          await new Promise((r) => setTimeout(r, this.cancelPollMs));
        }
        const polled = await broker.getOpenOrders(position.accountSlot);
        const stillPending = polled.filter(
          (o) => o.contract === position.contract && isOrderPending(o)
        );
        remainingPending = stillPending.length;
        if (remainingPending > 0) {
          for (const ord of stillPending) {
            await this.rateLimiter.schedule(position.accountSlot, () =>
              broker.cancelOrder(position.accountSlot, ord.brokerOrderId)
            );
          }
        }
      }

      // Step 3: Verify exact live PositionBook netqty
      const livePositions = await broker.getOpenPositions(position.accountSlot);
      const liveBp = livePositions.find((p) => p.contract === position.contract);
      const liveNetQty = liveBp ? liveBp.netQty : 0;

      if (liveNetQty <= 0) {
        // Already exited by exchange SL or manual broker exit — send ZERO duplicate SELL orders
        const postOrders = await broker.getOpenOrders(position.accountSlot);
        const filledSlExists = postOrders.some(
          (o) => isSlSellOrder(o, position.contract) && o.status === 'COMPLETE'
        );
        const verifiedReason: ExitReason = filledSlExists
          ? position.costStopActivated
            ? 'COST_STOP_BE'
            : 'SL'
          : 'MANUAL_BROKER_EXIT';
        const realExitPrice = await this.resolveRealBrokerExitPrice(
          broker,
          position.accountSlot,
          position.contract,
          referencePrice ?? position.activeSlPrice
        );
        const closedPos = this.positionManager.applyExitFill(
          closingPos,
          closingPos.openQty,
          realExitPrice,
          verifiedReason,
          0,
          nowIso
        );
        return {
          position: closedPos,
          execution: null,
          executions: [],
          duplicatePrevented: false,
          zeroSellSentAlreadyClosed: true,
          cancelledPendingCount,
          needsEscalation: false,
        };
      }

      // Step 4: Place freeze-sliced marketable LIMIT SELL with 3x retry (1s backoff)
      // Always fetch fresh live LTP via Zebu GetQuotes first so a stale/dropped WebSocket at 15:15
      // never falls back to a higher avgEntryPrice and leaves exit orders unfilled.
      const qtyToExit = Math.min(closingPos.openQty, liveNetQty);
      let exitRefLtp = referencePrice ?? position.avgEntryPrice;
      if (broker.getLiveQuote) {
        try {
          const freshLp = await broker.getLiveQuote(
            position.accountSlot,
            exchange,
            position.instrumentToken
          );
          if (freshLp && freshLp > 0) {
            exitRefLtp = freshLp;
          }
        } catch {
          // Fallback to passed referencePrice
        }
      }
      const limitPrice = computeMarketableExitLimitPrice(exitRefLtp, tickSize);
      const slices = sliceUnderFreezeQty({ totalQty: qtyToExit, lotSize, exchange });
      const executions: Array<Omit<AccountExecutionRecord, 'id'>> = [];
      let workingPos = closingPos;
      let anyError: string | null = null;

      for (let i = 0; i < slices.length; i += 1) {
        const sliceQty = slices[i];
        const intentId = `ZH-EXIT:${position.index}:${position.expiryDate}:ACC${position.accountSlot}:P${position.id}:${purpose}:Q${qtyToExit}:S${i + 1}`;

        let placed = false;
        let lastErrMsg = '';
        for (let attempt = 1; attempt <= 3 && !placed; attempt += 1) {
          // Before retrying a failed/timed-out SELL slice, verify live PositionBook netqty
          // so we NEVER double-sell if Zebu actually accepted/filled the previous attempt.
          if (attempt > 1) {
            try {
              const retryPos = await broker.getOpenPositions(position.accountSlot);
              const retryBp = retryPos.find((p) => p.contract === position.contract);
              if (!retryBp || retryBp.netQty <= 0) {
                placed = true;
                break;
              }
            } catch {
              // Proceed with retry if PositionBook check itself fails transiently
            }
          }
          try {
            const response = await this.rateLimiter.schedule(position.accountSlot, () =>
              broker.placeOrder({
                accountSlot: position.accountSlot,
                clientIntentId: `${intentId}:A${attempt}`,
                exchange,
                contract: position.contract,
                token: position.instrumentToken,
                side: 'SELL',
                quantity: sliceQty,
                policy: 'LIMIT_BUFFER',
                orderType: 'LMT',
                limitPrice,
                referencePrice: limitPrice,
              })
            );

            const exec: Omit<AccountExecutionRecord, 'id'> = {
              sessionId: position.sessionId,
              signalId: position.signalId,
              positionId: position.id,
              accountSlot: position.accountSlot,
              index: position.index,
              executionMode,
              intentId: `${intentId}:A${attempt}`,
              purpose,
              side: 'SELL',
              contract: position.contract,
              requestedQty: sliceQty,
              filledQty: response.filledQty,
              avgFillPrice: response.avgFillPrice,
              brokerOrderId: response.brokerOrderId,
              orderStatus: response.status,
              rejectionReason: response.rejectionReason,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            executions.push(exec);

            if (response.accepted && response.status !== 'REJECTED') {
              placed = true;
              if (response.filledQty > 0 && response.avgFillPrice !== null) {
                const charges = chargesEstimator
                  ? chargesEstimator(response.filledQty, response.avgFillPrice)
                  : 0;
                workingPos = this.positionManager.applyExitFill(
                  workingPos,
                  Math.min(response.filledQty, workingPos.openQty),
                  response.avgFillPrice,
                  exitReason,
                  charges,
                  nowIso
                );
              }
            } else {
              lastErrMsg = response.rejectionReason || `Exit rejected (attempt ${attempt})`;
              if (attempt < 3 && this.retryBackoffMs > 0) {
                await new Promise((r) => setTimeout(r, this.retryBackoffMs));
              }
            }
          } catch (err) {
            lastErrMsg = err instanceof Error ? err.message : 'Transient broker error';
            if (attempt < 3 && this.retryBackoffMs > 0) {
              await new Promise((r) => setTimeout(r, this.retryBackoffMs));
            }
          }
        }

        if (!placed) {
          anyError = lastErrMsg || `Exit slice ${i + 1} failed after 3 attempts`;
        }
      }

      // Confirm netqty === 0 via PositionBook polling (up to 3 x 250ms)
      let confirmedFlat = workingPos.openQty === 0;
      for (let poll = 0; poll < 3 && !confirmedFlat; poll += 1) {
        if (this.confirmPollMs > 0) {
          await new Promise((r) => setTimeout(r, this.confirmPollMs));
        }
        const checkPos = await broker.getOpenPositions(position.accountSlot);
        const bp = checkPos.find((p) => p.contract === position.contract);
        if (!bp || bp.netQty <= 0) {
          confirmedFlat = true;
          if (workingPos.openQty > 0) {
            const realExit = await this.resolveRealBrokerExitPrice(
              broker,
              position.accountSlot,
              position.contract,
              limitPrice
            );
            workingPos = this.positionManager.applyExitFill(
              workingPos,
              workingPos.openQty,
              realExit,
              exitReason,
              0,
              nowIso
            );
          }
        }
      }

      const needsEscalation = Boolean(anyError) || !confirmedFlat;
      if (needsEscalation && workingPos.openQty > 0) {
        workingPos = {
          ...workingPos,
          status: 'RECONCILIATION_REQUIRED',
          updatedAt: new Date().toISOString(),
        };
      }

      return {
        position: workingPos,
        execution: executions[0] ?? null,
        executions,
        duplicatePrevented: false,
        zeroSellSentAlreadyClosed: false,
        cancelledPendingCount,
        needsEscalation,
        escalationReason: anyError ?? (!confirmedFlat ? 'Position still non-zero after exit confirmation polls.' : undefined),
      };
    };

    try {
      if (this.opts.locks) {
        return await this.opts.locks.withExitLock(position.accountSlot, runLocked);
      }
      return await runLocked();
    } finally {
      this.inflightExitPositions.delete(position.id);
    }
  }
}
