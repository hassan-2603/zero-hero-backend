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

  async dispatchParallelEntry(params: {
    signal: ZeroHeroSignalRecord;
    exchange: 'NFO' | 'BFO';
    officialLotSize: number;
    sizingPremium: number;
    executionMode: ExecutionMode;
    policy: OrderExecutionPolicy;
    capitalConfig: CapitalSizingConfig;
    participatingAccounts: AccountSlot[];
    broker: IBrokerExecutionAdapter;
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
    } = params;

    if (!signal.contract || !signal.instrumentToken || signal.winningSide === 'AMBIGUOUS') {
      throw new Error('Cannot dispatch entry for an unresolved or ambiguous signal.');
    }

    const snapshots = await broker.getAccountSnapshots();
    const participatingSet = new Set<AccountSlot>(participatingAccounts);
    const nowIso = new Date().toISOString();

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
        optionPremium: sizingPremium,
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

      const intentId = `ZH-ENTRY:${signal.index}:${signal.expiryDate}:SIG${signal.id}:ACC${account.accountSlot}`;
      if (this.submittedIntentIds.has(intentId)) {
        return {
          accountSlot: account.accountSlot,
          skipped: true,
          skippedReason: `Duplicate entry intent blocked (${intentId}).`,
          sizing,
          execution: null,
        };
      }

      this.submittedIntentIds.add(intentId);

      try {
        const res = await broker.placeOrder({
          accountSlot: account.accountSlot,
          clientIntentId: intentId,
          exchange,
          contract: signal.contract!,
          token: signal.instrumentToken!,
          side: 'BUY',
          quantity: sizing.orderQuantity,
          policy,
          referencePrice: sizingPremium,
        });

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
            intentId,
            purpose: 'ENTRY',
            side: 'BUY',
            contract: signal.contract!,
            requestedQty: sizing.orderQuantity,
            filledQty: res.filledQty,
            avgFillPrice: res.avgFillPrice,
            brokerOrderId: res.brokerOrderId,
            orderStatus: res.status,
            rejectionReason: res.rejectionReason,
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
            intentId,
            purpose: 'ENTRY',
            side: 'BUY',
            contract: signal.contract!,
            requestedQty: sizing.orderQuantity,
            filledQty: 0,
            avgFillPrice: null,
            brokerOrderId: null,
            orderStatus: 'REJECTED',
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
