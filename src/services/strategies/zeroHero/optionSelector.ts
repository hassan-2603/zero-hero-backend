import {
  LOCKED_ZERO_HERO_RULES,
  type OptionContractQuote,
  type OptionSide,
  type ZeroHeroIndex,
} from './zeroHeroTypes.js';

export interface OptionSelectionResult {
  ok: boolean;
  ce: OptionContractQuote | null;
  pe: OptionContractQuote | null;
  failureReason?: string;
}

export function getAcceptablePremiumRange(index: ZeroHeroIndex): {
  target: number;
  min: number;
  max: number;
} {
  const target = LOCKED_ZERO_HERO_RULES.referencePremium[index];
  return {
    target,
    min: Number((target * LOCKED_ZERO_HERO_RULES.refMinMultiplier).toFixed(4)),
    max: Number((target * LOCKED_ZERO_HERO_RULES.refMaxMultiplier).toFixed(4)),
  };
}

export function isPremiumInAcceptableRange(index: ZeroHeroIndex, premium: number): boolean {
  if (!Number.isFinite(premium) || premium <= 0) return false;
  const { min, max } = getAcceptablePremiumRange(index);
  return premium >= min && premium <= max;
}

/**
 * Selects one suitable OTM CE and one suitable OTM PE at 14:30 IST.
 * - CE must be strictly OTM: strike > underlyingSpot
 * - PE must be strictly OTM: strike < underlyingSpot
 * - Actual premium must satisfy 0.6x <= premium <= 1.5x of target reference premium
 *   (NIFTY: ₹12–₹30, SENSEX: ₹36–₹90)
 * - Never substitutes an out-of-range contract or fabricates a reference price.
 */
export function selectZeroHeroOptions(params: {
  index: ZeroHeroIndex;
  expiryDate: string;
  underlyingSpot: number;
  chainQuotes: OptionContractQuote[];
  nowMs: number;
  maxStalenessMs: number;
}): OptionSelectionResult {
  const { index, expiryDate, underlyingSpot, chainQuotes, nowMs, maxStalenessMs } = params;

  if (!Number.isFinite(underlyingSpot) || underlyingSpot <= 0) {
    return {
      ok: false,
      ce: null,
      pe: null,
      failureReason: `Invalid or missing underlying spot price for ${index}.`,
    };
  }

  const { target, min, max } = getAcceptablePremiumRange(index);

  const pickBestSide = (side: OptionSide): OptionContractQuote | null => {
    const candidates = chainQuotes.filter((q) => {
      if (q.index !== index || q.expiryDate !== expiryDate || q.side !== side) return false;
      if (!Number.isFinite(q.ltp) || q.ltp <= 0) return false;
      if (nowMs - q.timestampMs > maxStalenessMs) return false;
      // Strict OTM check
      if (side === 'CE' && !(q.strike > underlyingSpot)) return false;
      if (side === 'PE' && !(q.strike < underlyingSpot)) return false;
      // Strict [0.6x, 1.5x] reference premium range
      return isPremiumInAcceptableRange(index, q.ltp);
    });

    if (candidates.length === 0) return null;

    // Closest to target reference premium (₹20 NIFTY / ₹60 SENSEX); deterministic tie-break by strike distance
    candidates.sort((a, b) => {
      const diffA = Math.abs(a.ltp - target);
      const diffB = Math.abs(b.ltp - target);
      if (diffA !== diffB) return diffA - diffB;
      return Math.abs(a.strike - underlyingSpot) - Math.abs(b.strike - underlyingSpot);
    });

    return candidates[0];
  };

  const ce = pickBestSide('CE');
  const pe = pickBestSide('PE');

  if (!ce || !pe) {
    const missing: string[] = [];
    if (!ce) missing.push(`OTM CE within ₹${min}–₹${max}`);
    if (!pe) missing.push(`OTM PE within ₹${min}–₹${max}`);
    return {
      ok: false,
      ce,
      pe,
      failureReason: `Data-quality failure for ${index} (${expiryDate}): could not verify ${missing.join(' and ')}.`,
    };
  }

  return { ok: true, ce, pe };
}
