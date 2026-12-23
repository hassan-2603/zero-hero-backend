import { LOCKED_ZERO_HERO_RULES } from './zeroHeroTypes.js';

export interface TriggerPair {
  ceTriggerPrice: number;
  peTriggerPrice: number;
}

/**
 * Calculates independent momentum triggers strictly from each option's
 * actual observed 14:30 reference premium (never from nominal ₹20/₹60).
 */
export function calculateTriggerPrice(actualReferencePremium: number): number {
  if (!Number.isFinite(actualReferencePremium) || actualReferencePremium <= 0) {
    throw new Error(`Invalid reference premium for trigger calculation: ${actualReferencePremium}`);
  }
  return Number((actualReferencePremium * LOCKED_ZERO_HERO_RULES.triggerMultiplier).toFixed(4));
}

export function calculateTriggers(
  ceReferencePremium: number,
  peReferencePremium: number
): TriggerPair {
  return {
    ceTriggerPrice: calculateTriggerPrice(ceReferencePremium),
    peTriggerPrice: calculateTriggerPrice(peReferencePremium),
  };
}
