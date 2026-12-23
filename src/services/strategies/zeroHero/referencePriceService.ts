import { selectZeroHeroOptions } from './optionSelector.js';
import { calculateTriggers } from './triggerCalculator.js';
import type {
  ExpiryInstrumentMeta,
  OptionContractQuote,
  ReferencePriceRecord,
  ZeroHeroIndex,
} from './zeroHeroTypes.js';

export interface CaptureReferenceResult {
  ok: boolean;
  record: ReferencePriceRecord | null;
  failureReason?: string;
}

/**
 * 14:30 IST Observation & Reference-Price Recording Stage.
 * IMPORTANT: No order is placed at 14:30. This service only verifies,
 * selects, computes triggers, and returns the record to persist.
 */
export class ReferencePriceService {
  captureAt1430(params: {
    sessionId: number;
    index: ZeroHeroIndex;
    expiry: ExpiryInstrumentMeta;
    underlyingSpot: number;
    chainQuotes: OptionContractQuote[];
    observedAt: Date;
    maxStalenessMs: number;
  }): CaptureReferenceResult {
    const selection = selectZeroHeroOptions({
      index: params.index,
      expiryDate: params.expiry.expiryDate,
      underlyingSpot: params.underlyingSpot,
      chainQuotes: params.chainQuotes,
      nowMs: params.observedAt.getTime(),
      maxStalenessMs: params.maxStalenessMs,
    });

    if (!selection.ok || !selection.ce || !selection.pe) {
      return {
        ok: false,
        record: null,
        failureReason: selection.failureReason ?? 'Reference capture failed.',
      };
    }

    const { ceTriggerPrice, peTriggerPrice } = calculateTriggers(
      selection.ce.ltp,
      selection.pe.ltp
    );

    return {
      ok: true,
      record: {
        sessionId: params.sessionId,
        index: params.index,
        expiryDate: params.expiry.expiryDate,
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
        lotSize: params.expiry.lotSize,
        tickSize: params.expiry.tickSize,
        marketDataSource: selection.ce.source || params.expiry.source,
        observedAt: params.observedAt.toISOString(),
      },
    };
  }
}
