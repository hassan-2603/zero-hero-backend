import type { OptionCandle, OptionSide, ZeroHeroIndex } from './zeroHeroTypes.js';

export interface CandleValidationResult {
  accepted: boolean;
  reason?: string;
  candle?: OptionCandle;
}

/**
 * Validates, deduplicates, and tracks completed 1-minute option candles
 * strictly by instrument token. Never substitutes an underlying index candle.
 */
export class CandleProcessor {
  private readonly processedKeys = new Set<string>();
  private readonly lastCandleTimeByToken = new Map<string, number>();

  validateAndAccept(params: {
    candle: OptionCandle;
    expectedIndex: ZeroHeroIndex;
    expectedToken: string;
    expectedSide: OptionSide;
    nowMs: number;
    maxDelayMs?: number;
  }): CandleValidationResult {
    const { candle, expectedIndex, expectedToken, expectedSide, nowMs, maxDelayMs } = params;

    if (!candle.isComplete) {
      return { accepted: false, reason: 'Unfinished candle ignored.' };
    }

    if (candle.index !== expectedIndex) {
      return { accepted: false, reason: `Candle index mismatch (${candle.index} !== ${expectedIndex}).` };
    }

    if (candle.token !== expectedToken || candle.side !== expectedSide) {
      return {
        accepted: false,
        reason: `Candle instrument mismatch (token ${candle.token}, side ${candle.side}).`,
      };
    }

    if (
      !Number.isFinite(candle.open) ||
      !Number.isFinite(candle.high) ||
      !Number.isFinite(candle.low) ||
      !Number.isFinite(candle.close) ||
      candle.close <= 0
    ) {
      return { accepted: false, reason: 'Invalid OHLC values in option candle.' };
    }

    const dedupeKey = `${candle.index}:${candle.token}:${candle.time}`;
    if (this.processedKeys.has(dedupeKey)) {
      return { accepted: false, reason: `Duplicate candle ignored (${dedupeKey}).` };
    }

    if (maxDelayMs && maxDelayMs > 0) {
      // Candle closes at (time + 60) seconds
      const candleCloseMs = (candle.time + 60) * 1000;
      if (nowMs - candleCloseMs > maxDelayMs) {
        return {
          accepted: false,
          reason: `Stale option candle rejected (delay ${nowMs - candleCloseMs}ms > ${maxDelayMs}ms).`,
        };
      }
    }

    this.processedKeys.add(dedupeKey);
    this.lastCandleTimeByToken.set(candle.token, candle.time);
    return { accepted: true, candle };
  }

  hasMissingCandleGap(token: string, nextCandleTimeSec: number): boolean {
    const prev = this.lastCandleTimeByToken.get(token);
    if (prev === undefined) return false;
    return nextCandleTimeSec - prev > 60;
  }

  resetForIndex(index: ZeroHeroIndex): void {
    for (const key of Array.from(this.processedKeys)) {
      if (key.startsWith(`${index}:`)) {
        this.processedKeys.delete(key);
      }
    }
  }
}
