import {
  AccountOrderRateLimiter,
  roundToTick,
  sliceUnderFreezeQty,
} from '../../zebu/orderRateLimiter.js';
import type { AccountExecutionLocks } from './executionLocks.js';
import type {
  AccountExecutionRecord,
  AccountSlot,
  BrokerAccountSnapshot,
  CapitalSizingConfig,
  ExecutionMode,
  IBrokerExecutionAdapter,
  OrderExecutionPolicy,
  ZeroHeroSignalRecord,
} from './zeroHeroTypes.js';

export interface AccountSizingResult {
  accountSlot: AccountSlot;
  eligibleCapital: number;
  allocatedCapital: number;
  affordableLots: number;
  orderQuantity: number;
  skippedReason?: string;
}

/**
 * Computes exact per-account order quantity without ever exceeding
 * configured capital allocation or silently rounding upward.
 */
export function computeAccountOrderSize(params: {
  account: BrokerAccountSnapshot;
  capitalConfig: CapitalSizingConfig;
  optionPremium: number;
  officialLotSize: number;
}): AccountSizingResult {
  const { account, capitalConfig, optionPremium, officialLotSize } = params;

  if (!account.connected) {
    return {
      accountSlot: account.accountSlot,
      eligibleCapital: 0,
      allocatedCapital: 0,
      affordableLots: 0,
      orderQuantity: 0,
      skippedReason: 'Account disconnected.',
    };
  }

  if (!account.executionEnabled) {
    return {
      accountSlot: account.accountSlot,
      eligibleCapital: 0,
      allocatedCapital: 0,
      affordableLots: 0,
      orderQuantity: 0,
      skippedReason: 'Account auto execution paused.',
    };
  }

  if (!Number.isFinite(optionPremium) || optionPremium <= 0 || officialLotSize <= 0) {
    return {
      accountSlot: account.accountSlot,
      eligibleCapital: 0,
      allocatedCapital: 0,
      affordableLots: 0,
      orderQuantity: 0,
      skippedReason: 'Invalid option premium or official lot size.',
    };
  }

  const reserveFactor = Math.max(0, 1 - capitalConfig.reservedMarginPct / 100);
  const usableMargin = Math.max(0, account.availableMargin * reserveFactor);
  const costPerLot = optionPremium * officialLotSize;

  if (capitalConfig.sizingMode === 'FIXED_LOTS') {
    const requestedLots = Math.max(0, Math.floor(capitalConfig.fixedLots));
    const maxAffordableLots = Math.floor(usableMargin / costPerLot);
    const safeLots = Math.min(requestedLots, maxAffordableLots);
    if (safeLots <= 0) {
      return {
        accountSlot: account.accountSlot,
        eligibleCapital: usableMargin,
        allocatedCapital: requestedLots * costPerLot,
        affordableLots: 0,
        orderQuantity: 0,
        skippedReason: `Insufficient margin for 1 lot (need ₹${costPerLot.toFixed(2)}, usable ₹${usableMargin.toFixed(2)}).`,
      };
    }
    return {
      accountSlot: account.accountSlot,
      eligibleCapital: usableMargin,
      allocatedCapital: Number((safeLots * costPerLot).toFixed(2)),
      affordableLots: safeLots,
      orderQuantity: safeLots * officialLotSize,
    };
  }

  // Percentage-based allocation: COMPOUNDING_PCT (current equity) or FIXED_CAPITAL_PCT (starting capital)
  const baseCapital =
    capitalConfig.sizingMode === 'FIXED_CAPITAL_PCT' && capitalConfig.fixedStartingCapital > 0
      ? Math.min(capitalConfig.fixedStartingCapital, usableMargin)
      : usableMargin;

  const capitalAllocation = Number(
    ((baseCapital * capitalConfig.capitalUsedPct) / 100).toFixed(4)
  );
  const affordableLots = Math.floor(capitalAllocation / costPerLot);
  const orderQuantity = affordableLots * officialLotSize;

  if (affordableLots <= 0) {
    return {
      accountSlot: account.accountSlot,
      eligibleCapital: baseCapital,
      allocatedCapital: capitalAllocation,
      affordableLots: 0,
      orderQuantity: 0,
      skippedReason: `Allocated capital ₹${capitalAllocation.toFixed(2)} is below 1 lot cost ₹${costPerLot.toFixed(2)}.`,
    };
  }

  return {
    accountSlot: account.accountSlot,
    eligibleCapital: baseCapital,
    allocatedCapital: capitalAllocation,
    affordableLots,
    orderQuantity,
  };
}

export interface ParallelEntryAccountOutcome {
  accountSlot: AccountSlot;
  skipped: boolean;
  skippedReason?: string;
  sizing: AccountSizingResult;
  execution: Omit<AccountExecutionRecord, 'id'> | null;
}

/**
 * Distributes ONE validated strategy signal to all eligible, connected,
 * and execution-enabled Zebu accounts (Slots 1–4) in parallel.
 * An error or rejection in one account NEVER blocks or alters other accounts.
 */
export class AccountExecutionDispatcher {
  private readonly submittedIntentIds = new Set<string>();

  constructor(private readonly rateLimiter: AccountOrderRateLimiter = new AccountOrderRateLimiter(115)) {}

  async dispatchParallelEntry(params: {
    signal: ZeroHeroSignalRecord;
    exchange: 'NFO' | 'BFO';
    officialLotSize: number;
    tickSize?: number;
    sizingPremium: number;
    executionMode: ExecutionMode;
    policy: OrderExecutionPolicy;
    capitalConfig: CapitalSizingConfig;
    participatingAccounts: AccountSlot[];
    broker: IBrokerExecutionAdapter;
    locks?: AccountExecutionLocks;
    entryBufferPct?: number; // default 1.5% (same as NIFTY_INTRADAY)
  }): Promise<ParallelEntryAccountOutcome[]> {
    const {
      signal,
      exchange,
      officialLotSize,
      sizingPremium,
      executionMode,
      policy,
      capitalConfig,
      participatingAccounts,
      broker,
      locks,
    } = params;
    const tickSize = params.tickSize ?? 0.05;
    const entryBufferPct = params.entryBufferPct ?? 4.0;

    if (!signal.contract || !signal.instrumentToken || signal.winningSide === 'AMBIGUOUS') {
      throw new Error('Cannot dispatch entry for an unresolved or ambiguous signal.');
    }

    const snapshots = await broker.getAccountSnapshots();
    const participatingSet = new Set<AccountSlot>(participatingAccounts);
    const nowIso = new Date().toISOString();

    // Compute exact buffered BUY limit price (+1.5% by default) BEFORE sizing
    // so Zebu's limit-price margin block NEVER exceeds availableMargin even at 100% capital & 0% reserve.
    const buyLimitPrice =
      policy === 'MARKET'
        ? undefined
        : roundToTick(sizingPremium * (1 + entryBufferPct / 100), tickSize);
    const effectiveSizingPremium = buyLimitPrice ?? sizingPremium;

    const tasks = snapshots.map(async (account): Promise<ParallelEntryAccountOutcome> => {
      if (!participatingSet.has(account.accountSlot)) {
        return {
          accountSlot: account.accountSlot,
          skipped: true,
          skippedReason: 'Excluded from Zero Hero participating accounts.',
          sizing: {
            accountSlot: account.accountSlot,
            eligibleCapital: 0,
            allocatedCapital: 0,
            affordableLots: 0,
            orderQuantity: 0,
            skippedReason: 'Not participating.',
          },
          execution: null,
        };
      }

      const sizing = computeAccountOrderSize({
        account,
        capitalConfig,
        optionPremium: effectiveSizingPremium,
        officialLotSize,
      });

      if (sizing.orderQuantity <= 0) {
        return {
          accountSlot: account.accountSlot,
          skipped: true,
          skippedReason: sizing.skippedReason ?? 'Zero affordable quantity.',
          sizing,
          execution: null,
        };
      }

      const baseIntentId = `ZH-ENTRY:${signal.index}:${signal.expiryDate}:SIG${signal.id}:ACC${account.accountSlot}`;
      if (this.submittedIntentIds.has(baseIntentId)) {
        return {
          accountSlot: account.accountSlot,
          skipped: true,
          skippedReason: `Duplicate entry intent blocked (${baseIntentId}).`,
          sizing,
          execution: null,
        };
      }

      this.submittedIntentIds.add(baseIntentId);

      // Freeze-qty slicing (NFO NIFTY: 1,755 | BFO SENSEX: 1,000) through <10/sec FIFO rate limiter
      const slices = sliceUnderFreezeQty({
        totalQty: sizing.orderQuantity,
        lotSize: officialLotSize,
        exchange,
      });

      let totalFilledQty = 0;
      let totalFillValue = 0;
      let firstOrderId: string | null = null;
      let anyAccepted = false;
      let lastRejection: string | null = null;

      const submitSlices = async () => {
        for (let i = 0; i < slices.length; i += 1) {
          const sliceQty = slices[i];
          const sliceIntentId = slices.length > 1 ? `${baseIntentId}:S${i + 1}` : baseIntentId;
          const res = await this.rateLimiter.schedule(account.accountSlot, () =>
            broker.placeOrder({
              accountSlot: account.accountSlot,
              clientIntentId: sliceIntentId,
              exchange,
              contract: signal.contract!,
              token: signal.instrumentToken!,
              side: 'BUY',
              quantity: sliceQty,
              policy,
              orderType: policy === 'MARKET' ? 'MKT' : 'LMT',
              limitPrice: buyLimitPrice,
              referencePrice: buyLimitPrice ?? sizingPremium,
            })
          );

          if (res.accepted && res.status !== 'REJECTED') {
            anyAccepted = true;
            if (!firstOrderId && res.brokerOrderId) firstOrderId = res.brokerOrderId;
            if (res.filledQty > 0 && res.avgFillPrice !== null) {
              totalFilledQty += res.filledQty;
              totalFillValue += res.filledQty * res.avgFillPrice;
            }
          } else {
            lastRejection = res.rejectionReason || 'Entry slice rejected by broker';
          }
        }
      };

      try {
        if (locks) {
          await locks.withEntryLock(account.accountSlot, submitSlices);
        } else {
          await submitSlices();
        }

        const weightedAvgFill =
          totalFilledQty > 0 ? Number((totalFillValue / totalFilledQty).toFixed(4)) : null;
        const orderStatus =
          !anyAccepted && totalFilledQty === 0
            ? 'REJECTED'
            : totalFilledQty >= sizing.orderQuantity
              ? 'COMPLETE'
              : totalFilledQty > 0
                ? 'PARTIAL'
                : 'OPEN';

        return {
          accountSlot: account.accountSlot,
          skipped: false,
          sizing,
          execution: {
            sessionId: signal.sessionId,
            signalId: signal.id,
            positionId: null,
            accountSlot: account.accountSlot,
            index: signal.index,
            executionMode,
            intentId: baseIntentId,
            purpose: 'ENTRY',
            side: 'BUY',
            contract: signal.contract!,
            requestedQty: sizing.orderQuantity,
            filledQty: totalFilledQty,
            avgFillPrice: weightedAvgFill,
            brokerOrderId: firstOrderId,
            orderStatus,
            rejectionReason: anyAccepted ? null : lastRejection,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        };
      } catch (err) {
        // Isolated failure: record rejection for this account without affecting other accounts
        return {
          accountSlot: account.accountSlot,
          skipped: false,
          sizing,
          execution: {
            sessionId: signal.sessionId,
            signalId: signal.id,
            positionId: null,
            accountSlot: account.accountSlot,
            index: signal.index,
            executionMode,
            intentId: baseIntentId,
            purpose: 'ENTRY',
            side: 'BUY',
            contract: signal.contract!,
            requestedQty: sizing.orderQuantity,
            filledQty: totalFilledQty,
            avgFillPrice:
              totalFilledQty > 0 ? Number((totalFillValue / totalFilledQty).toFixed(4)) : null,
            brokerOrderId: firstOrderId,
            orderStatus: totalFilledQty > 0 ? 'PARTIAL' : 'REJECTED',
            rejectionReason: err instanceof Error ? err.message : 'Broker submission error',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        };
      }
    });

    return Promise.all(tasks);
  }
}
