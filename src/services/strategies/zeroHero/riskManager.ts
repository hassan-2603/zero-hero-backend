import {
  LOCKED_ZERO_HERO_RULES,
  type ExitReason,
  type OptionCandle,
  type ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

export interface RiskLevels {
  initialSlPrice: number;
  activeSlPrice: number;
  costStopActivationPrice: number;
  targetPrice: number;
}

export type RiskAction =
  | { kind: 'NONE' }
  | { kind: 'ACTIVATE_COST_STOP'; newSlPrice: number; triggerPrice: number }
  | { kind: 'EXIT'; exitReason: ExitReason; triggerPrice: number };

/**
 * Computes exact per-account risk thresholds from actual average fill price:
 * - Initial SL = avgEntry × 0.50
 * - Cost-stop activation = avgEntry × 2.00 (moves SL permanently to avgEntry)
 * - Target = avgEntry × 3.00 (full exit, no partials)
 */
export function computeRiskLevels(
  avgEntryPrice: number,
  costStopAlreadyActivated = false
): RiskLevels {
  if (!Number.isFinite(avgEntryPrice) || avgEntryPrice <= 0) {
    throw new Error(`Invalid actual average entry price: ${avgEntryPrice}`);
  }
  const initialSlPrice = Number(
    (avgEntryPrice * LOCKED_ZERO_HERO_RULES.initialSlMultiplier).toFixed(4)
  );
  const costStopActivationPrice = Number(
    (avgEntryPrice * LOCKED_ZERO_HERO_RULES.costStopActivationMultiplier).toFixed(4)
  );
  const targetPrice = Number(
    (avgEntryPrice * LOCKED_ZERO_HERO_RULES.targetMultiplier).toFixed(4)
  );

  return {
    initialSlPrice,
    activeSlPrice: costStopAlreadyActivated ? Number(avgEntryPrice.toFixed(4)) : initialSlPrice,
    costStopActivationPrice,
    targetPrice,
  };
}

/**
 * Evaluates live option ticks chronologically for an open account position.
 * Never reverts cost-stop back to 50% SL once activated.
 */
export function evaluateLiveTickRisk(
  position: ZeroHeroPositionRecord,
  liveOptionLtp: number
): RiskAction {
  if (
    position.openQty <= 0 ||
    (position.status !== 'OPEN' && position.status !== 'COST_STOP_ACTIVE')
  ) {
    return { kind: 'NONE' };
  }

  if (!Number.isFinite(liveOptionLtp) || liveOptionLtp <= 0) {
    return { kind: 'NONE' };
  }

  // 1. Check stop-loss / break-even exit first
  if (liveOptionLtp <= position.activeSlPrice) {
    return {
      kind: 'EXIT',
      exitReason: position.costStopActivated ? 'COST_STOP_BE' : 'SL',
      triggerPrice: position.activeSlPrice,
    };
  }

  // 2. Check 3x target
  if (liveOptionLtp >= position.targetPrice) {
    return {
      kind: 'EXIT',
      exitReason: 'TARGET',
      triggerPrice: position.targetPrice,
    };
  }

  // 3. Check one-time 2x cost-stop activation (moves SL permanently to actual avg entry)
  if (!position.costStopActivated && liveOptionLtp >= position.costStopActivationPrice) {
    return {
      kind: 'ACTIVATE_COST_STOP',
      newSlPrice: Number(position.avgEntryPrice.toFixed(4)),
      triggerPrice: position.costStopActivationPrice,
    };
  }

  return { kind: 'NONE' };
}

/**
 * Historical candle-based evaluation using the conservative backtest rule:
 * If SL and Target are both touched within the same 1-minute candle, SL takes priority.
 */
export function evaluateHistoricalCandleRisk(
  position: ZeroHeroPositionRecord,
  candle: OptionCandle
): {
  costStopActivatedNow: boolean;
  exitReason: ExitReason | null;
  exitPrice: number | null;
} {
  if (position.openQty <= 0) {
    return { costStopActivatedNow: false, exitReason: null, exitPrice: null };
  }

  const slHit = candle.low <= position.activeSlPrice;
  const targetHit = candle.high >= position.targetPrice;

  // Conservative rule: if both SL and Target touched in the same candle, SL takes priority
  if (slHit) {
    return {
      costStopActivatedNow: false,
      exitReason: position.costStopActivated ? 'COST_STOP_BE' : 'SL',
      exitPrice: position.activeSlPrice,
    };
  }

  if (targetHit) {
    return {
      costStopActivatedNow: false,
      exitReason: 'TARGET',
      exitPrice: position.targetPrice,
    };
  }

  // Check 2x cost-stop activation on candle high
  if (!position.costStopActivated && candle.high >= position.costStopActivationPrice) {
    return {
      costStopActivatedNow: true,
      exitReason: null,
      exitPrice: null,
    };
  }

  return { costStopActivatedNow: false, exitReason: null, exitPrice: null };
}
