import type { AccountSlot } from '../strategies/zeroHero/zeroHeroTypes.js';

export const EXCHANGE_FREEZE_QTY = Object.freeze({
  NFO_NIFTY: 1755,
  BFO_SENSEX: 1000,
} as const);

export function roundToTick(price: number, tickSize = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return tickSize;
  const rounded = Math.round(price / tickSize) * tickSize;
  return Number(Math.max(tickSize, rounded).toFixed(4));
}

export function floorToTick(price: number, tickSize = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return tickSize;
  const floored = Math.floor(price / tickSize) * tickSize;
  return Number(Math.max(tickSize, floored).toFixed(4));
}

/**
 * Slices a total order quantity into valid exchange freeze-qty chunks
 * that are exact multiples of the official lot size.
 * - NFO NIFTY freeze qty: 1,755
 * - BFO SENSEX freeze qty: 1,000
 */
export function sliceUnderFreezeQty(params: {
  totalQty: number;
  lotSize: number;
  exchange: 'NFO' | 'BFO';
  customFreezeQty?: number;
}): number[] {
  const { totalQty, lotSize, exchange, customFreezeQty } = params;
  if (totalQty <= 0) return [];
  const safeLot = Math.max(1, lotSize);
  const freezeLimit =
    customFreezeQty ??
    (exchange === 'BFO' ? EXCHANGE_FREEZE_QTY.BFO_SENSEX : EXCHANGE_FREEZE_QTY.NFO_NIFTY);

  const maxLotsPerSlice = Math.max(1, Math.floor(freezeLimit / safeLot));
  const maxQtyPerSlice = maxLotsPerSlice * safeLot;

  const slices: number[] = [];
  let remaining = totalQty;
  while (remaining > 0) {
    const chunk = Math.min(remaining, maxQtyPerSlice);
    slices.push(chunk);
    remaining -= chunk;
  }
  return slices;
}

/**
 * Per-account FIFO rate limiter strictly enforcing <10 orders/sec
 * (default 115ms minimum spacing => <= 8.69 orders/sec per account slot).
 * Each account has its own independent FIFO queue so Account 1 never slows Account 2.
 */
export class AccountOrderRateLimiter {
  private readonly queues = new Map<AccountSlot, Promise<unknown>>();
  private readonly lastRunAt = new Map<AccountSlot, number>();

  constructor(private readonly minIntervalMs = 115) {}

  schedule<T>(accountSlot: AccountSlot, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(accountSlot) ?? Promise.resolve();

    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.minIntervalMs > 0) {
          const last = this.lastRunAt.get(accountSlot) ?? 0;
          const elapsed = Date.now() - last;
          if (elapsed < this.minIntervalMs) {
            await new Promise((r) => setTimeout(r, this.minIntervalMs - elapsed));
          }
        }
        this.lastRunAt.set(accountSlot, Date.now());
        return task();
      });

    this.queues.set(accountSlot, next);
    return next;
  }
}
