import { computeRiskLevels } from './riskManager.js';
import type {
  AccountSlot,
  IBrokerExecutionAdapter,
  ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

export interface AccountReconciliationReport {
  accountSlot: AccountSlot;
  connected: boolean;
  discrepancies: string[];
  updatedPositions: ZeroHeroPositionRecord[];
  ok: boolean;
}

export interface FullReconciliationResult {
  ok: boolean;
  reconciledAt: string;
  accountReports: AccountReconciliationReport[];
}

/**
 * Reconciles persisted strategy positions and pending orders against
 * live broker state across all four accounts.
 * Used both on backend restart recovery and manual operator reconciliation.
 */
export class ReconciliationService {
  async reconcileAllAccounts(params: {
    persistedPositions: ZeroHeroPositionRecord[];
    broker: IBrokerExecutionAdapter;
  }): Promise<FullReconciliationResult> {
    const { persistedPositions, broker } = params;
    const accounts = await broker.getAccountSnapshots();
    const nowIso = new Date().toISOString();

    const accountReports: AccountReconciliationReport[] = [];

    for (const acc of accounts) {
      const slotPositions = persistedPositions.filter(
        (p) => p.accountSlot === acc.accountSlot && p.status !== 'CLOSED' && p.status !== 'REJECTED'
      );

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
        const brokerByContract = new Map(brokerPositions.map((bp) => [bp.contract, bp]));

        for (const pos of slotPositions) {
          const bp = brokerByContract.get(pos.contract);
          const brokerQty = bp ? bp.netQty : 0;

          if (brokerQty === 0 && pos.openQty > 0) {
            discrepancies.push(
              `Acc ${acc.accountSlot} ${pos.contract}: persisted openQty=${pos.openQty}, broker netQty=0.`
            );
            updatedPositions.push({
              ...pos,
              status: 'RECONCILIATION_REQUIRED',
              updatedAt: nowIso,
            });
          } else if (brokerQty > 0 && brokerQty !== pos.openQty) {
            discrepancies.push(
              `Acc ${acc.accountSlot} ${pos.contract}: quantity mismatch (persisted=${pos.openQty}, broker=${brokerQty}). Syncing to broker qty & flagging reconciliation.`
            );
            const avgPrice = bp && bp.avgPrice > 0 ? bp.avgPrice : pos.avgEntryPrice;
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
            // Reconstruct exact SL / cost-stop / target state from persisted entry + cost-stop flag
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
  }
}
