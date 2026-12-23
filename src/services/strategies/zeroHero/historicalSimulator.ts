import { EntrySignalService } from './entrySignalService.js';
import { selectZeroHeroOptions } from './optionSelector.js';
import { computeRiskLevels, evaluateHistoricalCandleRisk } from './riskManager.js';
import { calculateTriggers } from './triggerCalculator.js';
import {
  getISTDateTimeParts,
  type ExitReason,
  type OptionCandle,
  type OptionContractQuote,
  type OptionSide,
  type ZeroHeroIndex,
  type ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

export interface HistoricalExpiryDayInput {
  index: ZeroHeroIndex;
  expiryDate: string;
  underlyingSpot1430: number;
  lotSize: number;
  tickSize: number;
  chainAt1430: OptionContractQuote[];
  ceCandles: OptionCandle[];
  peCandles: OptionCandle[];
  /** Optional backtest cost model (kept distinct from live broker charges) */
  roundTripCostPerLot?: number;
  lots?: number;
}

export interface HistoricalTradeResult {
  index: ZeroHeroIndex;
  expiryDate: string;
  status: 'TRADE' | 'NO_TRADE' | 'BLOCKED';
  blockedReason?: string;
  ceContract?: string;
  peContract?: string;
  ceReference?: number;
  peReference?: number;
  ceTrigger?: number;
  peTrigger?: number;
  winningSide?: OptionSide;
  signalCandleTime?: number;
  entryPrice?: number;
  initialSl?: number;
  costStopActivated?: boolean;
  targetPrice?: number;
  exitPrice?: number;
  exitReason?: ExitReason;
  grossPnl?: number;
  netPnl?: number;
}

/**
 * Deterministic Historical Simulation Engine for Zero Hero (VS[0] main rules).
 * Reproduces:
 * - 14:30 OTM CE/PE selection within 0.6x–1.5x
 * - 1.75x independent trigger calculation
 * - Completed 1m candle confirmation <= 15:05 IST
 * - Next-candle open entry
 * - Conservative same-candle SL priority
 * - 50% SL, 2x cost-stop (permanent), 3x target, 15:15 IST compulsory time exit
 */
export function simulateHistoricalExpiryDay(
  input: HistoricalExpiryDayInput
): HistoricalTradeResult {
  const { index, expiryDate, underlyingSpot1430, lotSize, chainAt1430, ceCandles, peCandles } =
    input;
  const lots = input.lots ?? 1;
  const costPerLot = input.roundTripCostPerLot ?? 0;

  const refTimestampMs = chainAt1430[0]?.timestampMs ?? Date.now();
  const selection = selectZeroHeroOptions({
    index,
    expiryDate,
    underlyingSpot: underlyingSpot1430,
    chainQuotes: chainAt1430,
    nowMs: refTimestampMs,
    maxStalenessMs: 60_000,
  });

  if (!selection.ok || !selection.ce || !selection.pe) {
    return {
      index,
      expiryDate,
      status: 'BLOCKED',
      blockedReason: selection.failureReason,
    };
  }

  const { ceTriggerPrice, peTriggerPrice } = calculateTriggers(selection.ce.ltp, selection.pe.ltp);
  const reference = {
    sessionId: 0,
    index,
    expiryDate,
    ceContract: selection.ce.contract,
    ceStrike: selection.ce.strike,
    ceToken: selection.ce.token,
    ceReferencePremium: selection.ce.ltp,
    ceTriggerPrice,
    peContract: selection.pe.contract,
    peStrike: selection.pe.strike,
    peToken: selection.pe.token,
    peReferencePremium: selection.pe.ltp,
    peTriggerPrice,
    lotSize,
    tickSize: input.tickSize,
    marketDataSource: 'HISTORICAL_SIM',
    observedAt: new Date(refTimestampMs).toISOString(),
  };

  const entryService = new EntrySignalService();
  const ceByTime = new Map(ceCandles.map((c) => [c.time, c]));
  const peByTime = new Map(peCandles.map((c) => [c.time, c]));
  const allTimes = Array.from(new Set([...ceByTime.keys(), ...peByTime.keys()])).sort(
    (a, b) => a - b
  );

  let signalIndex = -1;
  let winningSide: OptionSide | null = null;
  let signalCandleTime: number | null = null;

  for (let i = 0; i < allTimes.length; i += 1) {
    const t = allTimes[i];
    const outcome = entryService.evaluateCompletedMinute({
      reference,
      ceCandle: ceByTime.get(t) ?? null,
      peCandle: peByTime.get(t) ?? null,
      alreadyLockedSide: winningSide,
    });

    if (outcome.kind === 'DEADLINE_PASSED') break;
    if (outcome.kind === 'AMBIGUOUS_SIMULTANEOUS_SIGNAL') {
      return {
        index,
        expiryDate,
        status: 'BLOCKED',
        blockedReason: outcome.reason,
        ceContract: selection.ce.contract,
        peContract: selection.pe.contract,
        ceReference: selection.ce.ltp,
        peReference: selection.pe.ltp,
        ceTrigger: ceTriggerPrice,
        peTrigger: peTriggerPrice,
      };
    }
    if (outcome.kind === 'SIGNAL') {
      winningSide = outcome.winningSide;
      signalCandleTime = t;
      signalIndex = i;
      break;
    }
  }

  if (!winningSide || signalIndex < 0 || signalIndex + 1 >= allTimes.length) {
    return {
      index,
      expiryDate,
      status: 'NO_TRADE',
      ceContract: selection.ce.contract,
      peContract: selection.pe.contract,
      ceReference: selection.ce.ltp,
      peReference: selection.pe.ltp,
      ceTrigger: ceTriggerPrice,
      peTrigger: peTriggerPrice,
    };
  }

  const winningMap = winningSide === 'CE' ? ceByTime : peByTime;
  const entryCandle = winningMap.get(allTimes[signalIndex + 1]);
  if (!entryCandle) {
    return { index, expiryDate, status: 'NO_TRADE' };
  }

  const entryPrice = entryCandle.open;
  const levels = computeRiskLevels(entryPrice, false);
  const qty = lots * lotSize;

  let simPos: ZeroHeroPositionRecord = {
    id: 0,
    sessionId: 0,
    signalId: 0,
    index,
    expiryDate,
    accountSlot: 1,
    contract: winningSide === 'CE' ? selection.ce.contract : selection.pe.contract,
    instrumentToken: winningSide === 'CE' ? selection.ce.token : selection.pe.token,
    strike: winningSide === 'CE' ? selection.ce.strike : selection.pe.strike,
    optionSide: winningSide,
    requestedQty: qty,
    filledQty: qty,
    openQty: qty,
    avgEntryPrice: entryPrice,
    initialSlPrice: levels.initialSlPrice,
    activeSlPrice: levels.activeSlPrice,
    costStopActivationPrice: levels.costStopActivationPrice,
    costStopActivated: false,
    costStopActivatedAt: null,
    targetPrice: levels.targetPrice,
    exitPrice: null,
    exitReason: null,
    brokerageAndCharges: costPerLot * lots,
    realizedPnl: 0,
    status: 'OPEN',
    openedAt: new Date(entryCandle.time * 1000).toISOString(),
    closedAt: null,
    updatedAt: new Date(entryCandle.time * 1000).toISOString(),
  };

  let exitPrice: number | null = null;
  let exitReason: ExitReason | null = null;

  for (let i = signalIndex + 1; i < allTimes.length; i += 1) {
    const c = winningMap.get(allTimes[i]);
    if (!c) continue;

    const closeIst = getISTDateTimeParts(new Date((c.time + 60) * 1000)).timeStr;
    const evalRes = evaluateHistoricalCandleRisk(simPos, c);

    if (evalRes.exitReason && evalRes.exitPrice !== null) {
      exitReason = evalRes.exitReason;
      exitPrice = evalRes.exitPrice;
      break;
    }

    if (evalRes.costStopActivatedNow) {
      const updatedLevels = computeRiskLevels(simPos.avgEntryPrice, true);
      simPos = {
        ...simPos,
        costStopActivated: true,
        activeSlPrice: updatedLevels.activeSlPrice,
      };
    }

    if (closeIst >= '15:15:00') {
      exitReason = 'TIME_EXIT_15_15';
      exitPrice = c.close;
      break;
    }
  }

  if (exitPrice === null || exitReason === null) {
    const lastCandle = winningMap.get(allTimes[allTimes.length - 1]);
    exitPrice = lastCandle ? lastCandle.close : entryPrice;
    exitReason = 'TIME_EXIT_15_15';
  }

  const grossPnl = Number(((exitPrice - entryPrice) * qty).toFixed(4));
  const netPnl = Number((grossPnl - costPerLot * lots).toFixed(4));

  return {
    index,
    expiryDate,
    status: 'TRADE',
    ceContract: selection.ce.contract,
    peContract: selection.pe.contract,
    ceReference: selection.ce.ltp,
    peReference: selection.pe.ltp,
    ceTrigger: ceTriggerPrice,
    peTrigger: peTriggerPrice,
    winningSide,
    signalCandleTime: signalCandleTime ?? undefined,
    entryPrice,
    initialSl: levels.initialSlPrice,
    costStopActivated: simPos.costStopActivated,
    targetPrice: levels.targetPrice,
    exitPrice,
    exitReason,
    grossPnl,
    netPnl,
  };
}
