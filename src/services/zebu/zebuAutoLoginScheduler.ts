import { getISTDateTimeParts, type AccountSlot } from '../strategies/zeroHero/zeroHeroTypes.js';

export interface AutoLoginSchedulerHooks {
  getSlotsWithSavedCredentials: () => Promise<AccountSlot[]>;
  autoLoginSlot: (slot: AccountSlot, now: Date) => Promise<{ ok: boolean; error?: string }>;
  refreshMarginsForConnected: (now: Date) => Promise<void>;
  onAudit?: (
    severity: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR',
    message: string,
    slot?: AccountSlot
  ) => Promise<void>;
}

/**
 * Authoritative IST (Asia/Kolkata) Server-Clock Auto-Login & Margin Sync Scheduler.
 * Runs 24/7 inside the backend independently of any browser connection.
 *
 * Schedule:
 * - 08:45:00 IST: Primary auto-login trigger for every account with saved encrypted credentials.
 * - 08:50..16:00 IST (every 5m): Independent per-account retry for any slot that failed at 08:45.
 * - 08:50..15:25 IST (every 5m): Automatic /Limits margin sync for all authenticated accounts.
 * - Idempotent per minute slot (`YYYY-MM-DD:HH:MM`) per account.
 */
export class ZebuAutoLoginScheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly lastAutoLoginSlotKey = new Map<AccountSlot, string>();
  private readonly retryPendingByDateSlot = new Map<string, boolean>();
  private lastMarginSyncSlotKey: string | null = null;

  constructor(private readonly hooks: AutoLoginSchedulerHooks) {}

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private retryKey(dateStr: string, slot: AccountSlot): string {
    return `${dateStr}:${slot}`;
  }

  isRetryPending(dateStr: string, slot: AccountSlot): boolean {
    return Boolean(this.retryPendingByDateSlot.get(this.retryKey(dateStr, slot)));
  }

  async tick(now: Date = new Date()): Promise<void> {
    const { dateStr, timeStr, minutesOfDay } = getISTDateTimeParts(now);
    const hhmm = timeStr.slice(0, 5); // HH:MM
    const slotKey = `${dateStr}:${hhmm}`;

    const isPrimaryTrigger = minutesOfDay === 8 * 60 + 45; // 08:45 IST
    const isRetryWindow =
      minutesOfDay >= 8 * 60 + 50 &&
      minutesOfDay <= 16 * 60 &&
      minutesOfDay % 5 === 0;
    const isMarginSyncWindow =
      minutesOfDay >= 8 * 60 + 50 &&
      minutesOfDay <= 15 * 60 + 25 &&
      minutesOfDay % 5 === 0;

    // 1. Primary 08:45 IST Auto-Login OR 5-Minute Retry for failed accounts
    if (isPrimaryTrigger || isRetryWindow) {
      const eligibleSlots = await this.hooks.getSlotsWithSavedCredentials();
      const targetSlots = eligibleSlots.filter((slot) => {
        // Idempotency guard per minute slot per account
        if (this.lastAutoLoginSlotKey.get(slot) === slotKey) return false;
        if (isPrimaryTrigger) return true;
        return this.isRetryPending(dateStr, slot);
      });

      // Run every account independently via Promise.allSettled — one failure never blocks others
      await Promise.allSettled(
        targetSlots.map(async (slot) => {
          this.lastAutoLoginSlotKey.set(slot, slotKey);
          try {
            const res = await this.hooks.autoLoginSlot(slot, now);
            if (res.ok) {
              this.retryPendingByDateSlot.delete(this.retryKey(dateStr, slot));
              await this.hooks.onAudit?.(
                'SUCCESS',
                `Account ${slot} automated QuickAuth login succeeded at ${hhmm} IST.`,
                slot
              );
            } else {
              this.retryPendingByDateSlot.set(this.retryKey(dateStr, slot), true);
              await this.hooks.onAudit?.(
                'WARN',
                `Account ${slot} auto-login failed at ${hhmm} IST (${res.error || 'unknown error'}). Scheduled 5-minute retry.`,
                slot
              );
            }
          } catch (err) {
            this.retryPendingByDateSlot.set(this.retryKey(dateStr, slot), true);
            await this.hooks.onAudit?.(
              'ERROR',
              `Account ${slot} auto-login error at ${hhmm} IST: ${
                err instanceof Error ? err.message : 'Unknown error'
              }. Scheduled 5-minute retry.`,
              slot
            );
          }
        })
      );
    }

    // 2. Automatic 5-Minute Margin Sync (08:50 to 15:25 IST)
    if (isMarginSyncWindow && this.lastMarginSyncSlotKey !== slotKey) {
      this.lastMarginSyncSlotKey = slotKey;
      try {
        await this.hooks.refreshMarginsForConnected(now);
      } catch {
        // Non-fatal; next 5m sync will retry
      }
    }
  }
}
