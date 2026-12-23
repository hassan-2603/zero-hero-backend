import type { AccountExecutionLocks } from './executionLocks.js';
import { PositionManager } from './positionManager.js';
import { computeRiskLevels } from './riskManager.js';
import { isSlSellOrder } from './slOrderManager.js';
import type {
  AccountSlot,
  ExitReason,
  IBrokerExecutionAdapter,
  ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

export interface AccountReconciliationReport {
  accountSlot: AccountSlot;
  connected: boolean;
  skippedDueToActiveLock?: boolean;
  discrepancies: string[];
  updatedPositions: ZeroHeroPositionRecord[];
  ok: boolean;
}

export interface FullReconciliationResult {
  ok: boolean;
  skippedReentrancy?: boolean;
  reconciledAt: string;
  accountReports: AccountReconciliationReport[];
}

/**
 * Hardened Reconciliation Service with:
 * - Synchronous re-entrancy lock (isRunning = true BEFORE any await).
 * - 1s debounce for WebSocket order_update bursts.
 * - Automatic pause/skip during active entry, active exit, or CLOSING status.
 * - Manual Exit Non-Interference: checks OrderBook for filled SL-LMT; if none filled,
 *   records MANUAL_BROKER_EXIT at Zebu's real exit price (TradeBook / daySellAvgPrice),
 *   sends zero orders, and never touches other open legs.
 */
export class ReconciliationService {
  private isRunning = false;
  private debounceTimer: NodeJS.Timeout | null = null;
  private readonly positionManager = new PositionManager();

  constructor(private readonly locks?: AccountExecutionLocks) {}

  scheduleDebouncedReconcile(fn: () => Promise<unknown>, debounceMs = 1000): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void fn();
    }, debounceMs);
  }

  private async resolveRealExitPrice(
    broker: IBrokerExecutionAdapter,
    slot: AccountSlot,
    contract: string,
    brokerPosDaySellAvg: number | undefined,
    fallback: number
  ): Promise<number> {
    if (broker.getTradeBook) {
      const trades = await broker.getTradeBook(slot);
      const sells = trades.filter(
        (t) => t.contract === contract && t.side === 'SELL' && t.quantity > 0 && t.price > 0
      );
      if (sells.length > 0) {
        const totalQty = sells.reduce((s, t) => s + t.quantity, 0);
        const totalVal = sells.reduce((s, t) => s + t.quantity * t.price, 0);
        if (totalQty > 0) return Number((totalVal / totalQty).toFixed(4));
      }
    }
    if (brokerPosDaySellAvg && brokerPosDaySellAvg > 0) {
      return brokerPosDaySellAvg;
    }
    return fallback;
  }

  async reconcileAllAccounts(params: {
    persistedPositions: ZeroHeroPositionRecord[];
    broker: IBrokerExecutionAdapter;
  }): Promise<FullReconciliationResult> {
    // Synchronous re-entrancy guard BEFORE any await
    if (this.isRunning) {
      return {
        ok: true,
        skippedReentrancy: true,
        reconciledAt: new Date().toISOString(),
        accountReports: [],
      };
    }

    this.isRunning = true;
    const { persistedPositions, broker } = params;

    try {
      const accounts = await broker.getAccountSnapshots();
      const nowIso = new Date().toISOString();
      const accountReports: AccountReconciliationReport[] = [];

      for (const acc of accounts) {
        const slotPositions = persistedPositions.filter(
          (p) => p.accountSlot === acc.accountSlot && p.status !== 'CLOSED' && p.status !== 'REJECTED'
        );

        // Pause during active entry, active exit, or CLOSING status
        const hasClosingPos = slotPositions.some((p) => p.status === 'CLOSING');
        if (
          hasClosingPos ||
          this.locks?.isEntryInProgress(acc.accountSlot) ||
          this.locks?.isExitInProgress(acc.accountSlot)
        ) {
          accountReports.push({
            accountSlot: acc.accountSlot,
            connected: acc.connected,
            skippedDueToActiveLock: true,
            discrepancies: [],
            updatedPositions: [],
            ok: true,
          });
          continue;
        }

        if (!acc.connected) {
          const discrepancies =
            slotPositions.length > 0
              ? [
                  `Account ${acc.accountSlot} is offline while ${slotPositions.length} strategy position(s) are persisted open.`,
                ]
              : [];
          accountReports.push({
            accountSlot: acc.accountSlot,
            connected: false,
            discrepancies,
            updatedPositions: slotPositions.map((p) => ({
              ...p,
              status: 'RECONCILIATION_REQUIRED',
              updatedAt: nowIso,
            })),
            ok: discrepancies.length === 0,
          });
          continue;
        }

        const discrepancies: string[] = [];
        const updatedPositions: ZeroHeroPositionRecord[] = [];

        try {
          const brokerPositions = await broker.getOpenPositions(acc.accountSlot);
          const brokerOrders = await broker.getOpenOrders(acc.accountSlot);
          const brokerByContract = new Map(brokerPositions.map((bp) => [bp.contract, bp]));

          for (const pos of slotPositions) {
            const bp = brokerByContract.get(pos.contract);
            const brokerQty = bp ? bp.netQty : 0;

            if (brokerQty <= 0 && pos.openQty > 0) {
              // Manual Exit Non-Interference: check OrderBook for filled SL-LMT
              const filledSlOrderExists = brokerOrders.some(
                (o) => isSlSellOrder(o, pos.contract) && o.status === 'COMPLETE'
              );
              const reason: ExitReason = filledSlOrderExists
                ? pos.costStopActivated
                  ? 'COST_STOP_BE'
                  : 'SL'
                : 'MANUAL_BROKER_EXIT';

              const realExitPrice = await this.resolveRealExitPrice(
                broker,
                acc.accountSlot,
                pos.contract,
                bp?.daySellAvgPrice,
                pos.activeSlPrice
              );

              const closed = this.positionManager.applyExitFill(
                pos,
                pos.openQty,
                realExitPrice,
                reason,
                0,
                nowIso
              );
              updatedPositions.push(closed);
            } else if (brokerQty > 0 && brokerQty !== pos.openQty) {
              discrepancies.push(
                `Acc ${acc.accountSlot} ${pos.contract}: quantity mismatch (persisted=${pos.openQty}, broker=${brokerQty}). Syncing to broker qty & flagging reconciliation.`
              );
              const avgPrice =
                bp?.dayBuyAvgPrice && bp.dayBuyAvgPrice > 0
                  ? bp.dayBuyAvgPrice
                  : bp && bp.avgPrice > 0
                    ? bp.avgPrice
                    : pos.avgEntryPrice;
              const levels = computeRiskLevels(avgPrice, pos.costStopActivated);
              updatedPositions.push({
                ...pos,
                openQty: brokerQty,
                filledQty: Math.max(pos.filledQty, brokerQty),
                avgEntryPrice: avgPrice,
                initialSlPrice: levels.initialSlPrice,
                activeSlPrice: levels.activeSlPrice,
                costStopActivationPrice: levels.costStopActivationPrice,
                targetPrice: levels.targetPrice,
                status: 'RECONCILIATION_REQUIRED',
                updatedAt: nowIso,
              });
            } else if (brokerQty > 0 && brokerQty === pos.openQty) {
              // Never revert breakeven back to -50%
              const levels = computeRiskLevels(pos.avgEntryPrice, pos.costStopActivated);
              updatedPositions.push({
                ...pos,
                initialSlPrice: levels.initialSlPrice,
                activeSlPrice: levels.activeSlPrice,
                costStopActivationPrice: levels.costStopActivationPrice,
                targetPrice: levels.targetPrice,
                status: pos.costStopActivated ? 'COST_STOP_ACTIVE' : 'OPEN',
                updatedAt: nowIso,
              });
            }
          }
        } catch (err) {
          discrepancies.push(
            `Acc ${acc.accountSlot} broker query failed: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`
          );
        }

        accountReports.push({
          accountSlot: acc.accountSlot,
          connected: true,
          discrepancies,
          updatedPositions,
          ok: discrepancies.length === 0,
        });
      }

      return {
        ok: accountReports.every((r) => r.ok),
        reconciledAt: nowIso,
        accountReports,
      };
    } finally {
      this.isRunning = false;
    }
  }
}
