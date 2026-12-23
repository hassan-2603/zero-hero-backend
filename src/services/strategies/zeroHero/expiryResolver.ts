import type { ExpiryInstrumentMeta, ZeroHeroIndex } from './zeroHeroTypes.js';

export interface InstrumentMasterRecord {
  index: ZeroHeroIndex;
  exchange: 'NFO' | 'BFO';
  expiryDate: string; // YYYY-MM-DD
  lotSize: number;
  tickSize: number;
  strikeInterval: number;
  isShiftedHoliday?: boolean;
  source: string;
}

export interface IInstrumentMasterProvider {
  getUpcomingExpiries(index: ZeroHeroIndex): Promise<InstrumentMasterRecord[]>;
}

/**
 * Resolves weekly expiry eligibility independently for NIFTY and SENSEX
 * from the broker's live instrument master and exchange expiry calendar.
 * Never hardcodes expiry dates, lot sizes, strike intervals, or tick sizes.
 */
export class ExpiryResolver {
  constructor(private readonly provider: IInstrumentMasterProvider) {}

  async resolveForDate(
    index: ZeroHeroIndex,
    istDateStr: string
  ): Promise<{
    eligible: boolean;
    expiry: ExpiryInstrumentMeta | null;
    reason: string;
  }> {
    const expiries = await this.provider.getUpcomingExpiries(index);
    const valid = expiries
      .filter(
        (e) =>
          e.index === index &&
          /^\d{4}-\d{2}-\d{2}$/.test(e.expiryDate) &&
          e.lotSize > 0 &&
          e.tickSize > 0 &&
          e.strikeInterval > 0
      )
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));

    if (valid.length === 0) {
      return {
        eligible: false,
        expiry: null,
        reason: `No valid instrument-master expiry records found for ${index}.`,
      };
    }

    const matchingToday = valid.find((e) => e.expiryDate === istDateStr);
    if (!matchingToday) {
      const next = valid.find((e) => e.expiryDate > istDateStr) ?? valid[0];
      return {
        eligible: false,
        expiry: {
          index: next.index,
          expiryDate: next.expiryDate,
          exchange: next.exchange,
          isShiftedHoliday: Boolean(next.isShiftedHoliday),
          lotSize: next.lotSize,
          tickSize: next.tickSize,
          strikeInterval: next.strikeInterval,
          source: next.source,
          verifiedAt: new Date().toISOString(),
        },
        reason: `${istDateStr} is not a weekly expiry day for ${index}. Next expiry: ${next.expiryDate}.`,
      };
    }

    return {
      eligible: true,
      expiry: {
        index: matchingToday.index,
        expiryDate: matchingToday.expiryDate,
        exchange: matchingToday.exchange,
        isShiftedHoliday: Boolean(matchingToday.isShiftedHoliday),
        lotSize: matchingToday.lotSize,
        tickSize: matchingToday.tickSize,
        strikeInterval: matchingToday.strikeInterval,
        source: matchingToday.source,
        verifiedAt: new Date().toISOString(),
      },
      reason: matchingToday.isShiftedHoliday
        ? `Confirmed shifted holiday expiry for ${index} on ${istDateStr}.`
        : `Confirmed weekly expiry for ${index} on ${istDateStr}.`,
    };
  }
}
