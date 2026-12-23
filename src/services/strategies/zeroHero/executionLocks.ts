import type { AccountSlot } from './zeroHeroTypes.js';

/**
 * Per-account concurrency lock coordinator.
 * - `withExitLock(slot, fn)` holds an exclusive lock across all retries & sleeps
 *   for that account, pausing reconciliation mid-exit or mid-breakeven-swap.
 * - `withEntryLock(slot, fn)` pauses reconciliation during active entry dispatch.
 */
export class AccountExecutionLocks {
  private readonly exitDepth = new Map<AccountSlot, number>();
  private readonly entryDepth = new Map<AccountSlot, number>();
  private readonly exitChains = new Map<AccountSlot, Promise<unknown>>();

  isExitInProgress(slot: AccountSlot): boolean {
    return (this.exitDepth.get(slot) ?? 0) > 0;
  }

  isEntryInProgress(slot: AccountSlot): boolean {
    return (this.entryDepth.get(slot) ?? 0) > 0;
  }

  isAnyExitInProgress(): boolean {
    for (const v of this.exitDepth.values()) {
      if (v > 0) return true;
    }
    return false;
  }

  isAnyEntryInProgress(): boolean {
    for (const v of this.entryDepth.values()) {
      if (v > 0) return true;
    }
    return false;
  }

  async withEntryLock<T>(slot: AccountSlot, fn: () => Promise<T>): Promise<T> {
    this.entryDepth.set(slot, (this.entryDepth.get(slot) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = Math.max(0, (this.entryDepth.get(slot) ?? 1) - 1);
      this.entryDepth.set(slot, next);
    }
  }

  async withExitLock<T>(slot: AccountSlot, fn: () => Promise<T>): Promise<T> {
    const prev = this.exitChains.get(slot) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.catch(() => undefined).then(() => gate);
    this.exitChains.set(slot, chain);

    await prev.catch(() => undefined);
    this.exitDepth.set(slot, (this.exitDepth.get(slot) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = Math.max(0, (this.exitDepth.get(slot) ?? 1) - 1);
      this.exitDepth.set(slot, next);
      release();
    }
  }
}
