import { getISTDateTimeParts, type ZeroHeroIndex } from './zeroHeroTypes.js';

export interface SchedulerHooks {
  on1430Observation: (index: ZeroHeroIndex, now: Date) => Promise<void>;
  on1505EntryDeadline: (index: ZeroHeroIndex, now: Date) => Promise<void>;
  on1515TimeExit: (index: ZeroHeroIndex, now: Date) => Promise<void>;
}

/**
 * Independent backend IST scheduler for Zero Hero.
 * Guarantees idempotent single invocation per (date, index, milestone)
 * even if tick() is called repeatedly or multiple timers fire.
 */
export class ZeroHeroScheduler {
  private readonly firedKeys = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly hooks: SchedulerHooks) {}

  start(intervalMs = 1000): void {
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

  async tick(now: Date = new Date()): Promise<void> {
    const { dateStr, timeStr } = getISTDateTimeParts(now);
    const indices: ZeroHeroIndex[] = ['NIFTY', 'SENSEX'];

    for (const index of indices) {
      if (timeStr >= '14:30:00' && timeStr < '15:05:00') {
        const key = `${dateStr}:${index}:14_30`;
        if (!this.firedKeys.has(key)) {
          this.firedKeys.add(key);
          await this.hooks.on1430Observation(index, now);
        }
      }

      if (timeStr >= '15:05:00') {
        const key = `${dateStr}:${index}:15_05`;
        if (!this.firedKeys.has(key)) {
          this.firedKeys.add(key);
          await this.hooks.on1505EntryDeadline(index, now);
        }
      }

      if (timeStr >= '15:15:00') {
        const key = `${dateStr}:${index}:15_15`;
        if (!this.firedKeys.has(key)) {
          this.firedKeys.add(key);
          await this.hooks.on1515TimeExit(index, now);
        }
      }
    }
  }
}
