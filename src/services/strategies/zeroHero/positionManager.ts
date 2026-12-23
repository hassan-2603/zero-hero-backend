import { computeRiskLevels } from './riskManager.js';
import type { ExitReason, ZeroHeroPositionRecord } from './zeroHeroTypes.js';

/**
 * Manages independent per-account position quantities, weighted average fills
 * (including partial fills), cost-stop persistence, and exit accounting.
 */
export class PositionManager {
  /**
   * Applies an entry fill (full or partial) to an account position, recalculating
   * weighted average entry price and risk thresholds strictly from actual fills.
   */
  applyEntryFill(
    pos: ZeroHeroPositionRecord,
    fillQty: number,
    fillPrice: number,
    timestampIso: string
  ): ZeroHeroPositionRecord {
    if (fillQty <= 0 || fillPrice <= 0) {
      throw new Error('Entry fill quantity and price must be positive.');
    }

    const prevFilled = pos.filledQty;
    const nextFilled = prevFilled + fillQty;
    if (nextFilled > pos.requestedQty) {
      throw new Error(
        `Entry fill (${nextFilled}) exceeds requested quantity (${pos.requestedQty}) for Acc ${pos.accountSlot}.`
      );
    }

    const weightedAvg =
      prevFilled === 0
        ? fillPrice
        : (pos.avgEntryPrice * prevFilled + fillPrice * fillQty) / nextFilled;

    const avgEntryPrice = Number(weightedAvg.toFixed(4));
    const levels = computeRiskLevels(avgEntryPrice, pos.costStopActivated);

    return {
      ...pos,
      filledQty: nextFilled,
      openQty: pos.openQty + fillQty,
      avgEntryPrice,
      initialSlPrice: levels.initialSlPrice,
      activeSlPrice: levels.activeSlPrice,
      costStopActivationPrice: levels.costStopActivationPrice,
      targetPrice: levels.targetPrice,
      status: pos.costStopActivated ? 'COST_STOP_ACTIVE' : 'OPEN',
      openedAt: pos.openedAt ?? timestampIso,
      updatedAt: timestampIso,
    };
  }

  /**
   * Activates cost-stop permanently (one-time). Never reverts SL back to 50%.
   */
  activateCostStop(
    pos: ZeroHeroPositionRecord,
    timestampIso: string
  ): ZeroHeroPositionRecord {
    if (pos.costStopActivated) return pos;
    const levels = computeRiskLevels(pos.avgEntryPrice, true);
    return {
      ...pos,
      activeSlPrice: levels.activeSlPrice,
      costStopActivated: true,
      costStopActivatedAt: timestampIso,
      status: 'COST_STOP_ACTIVE',
      updatedAt: timestampIso,
    };
  }

  /**
   * Applies an exit fill (full or partial). Never allows exiting more than openQty.
   */
  applyExitFill(
    pos: ZeroHeroPositionRecord,
    exitFillQty: number,
    exitFillPrice: number,
    exitReason: ExitReason,
    charges: number,
    timestampIso: string
  ): ZeroHeroPositionRecord {
    if (exitFillQty <= 0 || exitFillPrice < 0) {
      throw new Error('Invalid exit fill quantity or price.');
    }
    if (exitFillQty > pos.openQty) {
      throw new Error(
        `Refusing exit fill (${exitFillQty}) exceeding confirmed open quantity (${pos.openQty}) for Acc ${pos.accountSlot}.`
      );
    }

    const remainingQty = pos.openQty - exitFillQty;
    const grossDelta = (exitFillPrice - pos.avgEntryPrice) * exitFillQty;
    const totalCharges = Number((pos.brokerageAndCharges + charges).toFixed(4));
    const realizedPnl = Number((pos.realizedPnl + grossDelta - charges).toFixed(4));

    const fullyClosed = remainingQty === 0;

    return {
      ...pos,
      openQty: remainingQty,
      exitPrice: exitFillPrice,
      exitReason: fullyClosed ? exitReason : pos.exitReason,
      brokerageAndCharges: totalCharges,
      realizedPnl,
      status: fullyClosed ? 'CLOSED' : 'EXIT_PENDING',
      closedAt: fullyClosed ? timestampIso : null,
      updatedAt: timestampIso,
    };
  }
}
