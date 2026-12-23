import {
  getISTDateTimeParts,
  type OptionCandle,
  type OptionSide,
  type ReferencePriceRecord,
} from './zeroHeroTypes.js';

export type EntryEvaluationOutcome =
  | { kind: 'NO_SIGNAL'; reason: string }
  | { kind: 'DEADLINE_PASSED'; reason: string }
  | {
      kind: 'SIGNAL';
      winningSide: OptionSide;
      contract: string;
      token: string;
      strike: number;
      referencePremium: number;
      triggerPrice: number;
      signalCandle: OptionCandle;
      idempotencyKey: string;
    }
  | {
      kind: 'AMBIGUOUS_SIMULTANEOUS_SIGNAL';
      ceCandle: OptionCandle;
      peCandle: OptionCandle;
      idempotencyKey: string;
      reason: string;
    };

/**
 * Evaluates completed 1-minute CE and PE candles for the same minute timestamp.
 * Rules:
 * - Only completed candles qualify.
 * - Close >= Trigger qualifies (touching high without close >= trigger does NOT).
 * - Last permitted signal time is 15:05 IST (inclusive of 15:04-15:05 candle closing at 15:05).
 * - Simultaneous CE and PE trigger on the same completed candle produces a deterministic
 *   AMBIGUOUS_SIMULTANEOUS_SIGNAL state (never invents an arbitrary CE/PE preference).
 */
export class EntrySignalService {
  evaluateCompletedMinute(params: {
    reference: ReferencePriceRecord;
    ceCandle?: OptionCandle | null;
    peCandle?: OptionCandle | null;
    alreadyLockedSide?: OptionSide | null;
  }): EntryEvaluationOutcome {
    const { reference, ceCandle, peCandle, alreadyLockedSide } = params;

    if (alreadyLockedSide) {
      return {
        kind: 'NO_SIGNAL',
        reason: `Entry already locked to ${alreadyLockedSide} for ${reference.index} (${reference.expiryDate}).`,
      };
    }

    const sampleCandle = ceCandle ?? peCandle;
    if (!sampleCandle) {
      return { kind: 'NO_SIGNAL', reason: 'No completed option candles provided.' };
    }

    if (
      (ceCandle && !ceCandle.isComplete) ||
      (peCandle && !peCandle.isComplete)
    ) {
      return { kind: 'NO_SIGNAL', reason: 'Unfinished candle cannot trigger entry.' };
    }

    // Candle close time in IST (candle.time is open timestamp in seconds; closes +60s)
    const candleCloseDate = new Date((sampleCandle.time + 60) * 1000);
    const { timeStr } = getISTDateTimeParts(candleCloseDate);
    if (timeStr > '15:05:00') {
      return {
        kind: 'DEADLINE_PASSED',
        reason: `Signal candle closed at ${timeStr} IST, after 15:05:00 IST entry deadline.`,
      };
    }

    const ceTriggered = Boolean(
      ceCandle &&
        ceCandle.token === reference.ceToken &&
        ceCandle.close >= reference.ceTriggerPrice
    );
    const peTriggered = Boolean(
      peCandle &&
        peCandle.token === reference.peToken &&
        peCandle.close >= reference.peTriggerPrice
    );

    if (ceTriggered && peTriggered && ceCandle && peCandle) {
      return {
        kind: 'AMBIGUOUS_SIMULTANEOUS_SIGNAL',
        ceCandle,
        peCandle,
        idempotencyKey: `ZH:${reference.index}:${reference.expiryDate}:AMBIGUOUS:${sampleCandle.time}`,
        reason: `Simultaneous CE (${ceCandle.close} >= ${reference.ceTriggerPrice}) and PE (${peCandle.close} >= ${reference.peTriggerPrice}) trigger on the same completed candle. Blocked for explicit resolution.`,
      };
    }

    if (ceTriggered && ceCandle) {
      return {
        kind: 'SIGNAL',
        winningSide: 'CE',
        contract: reference.ceContract,
        token: reference.ceToken,
        strike: reference.ceStrike,
        referencePremium: reference.ceReferencePremium,
        triggerPrice: reference.ceTriggerPrice,
        signalCandle: ceCandle,
        idempotencyKey: `ZH:${reference.index}:${reference.expiryDate}:CE:${ceCandle.time}`,
      };
    }

    if (peTriggered && peCandle) {
      return {
        kind: 'SIGNAL',
        winningSide: 'PE',
        contract: reference.peContract,
        token: reference.peToken,
        strike: reference.peStrike,
        referencePremium: reference.peReferencePremium,
        triggerPrice: reference.peTriggerPrice,
        signalCandle: peCandle,
        idempotencyKey: `ZH:${reference.index}:${reference.expiryDate}:PE:${peCandle.time}`,
      };
    }

    return { kind: 'NO_SIGNAL', reason: 'Neither CE nor PE closed at or above trigger.' };
  }
}
