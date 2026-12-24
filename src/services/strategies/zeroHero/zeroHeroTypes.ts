export type ZeroHeroIndex = 'NIFTY' | 'SENSEX';
export type OptionSide = 'CE' | 'PE';
export type AccountSlot = 1 | 2 | 3 | 4;
export type ExecutionMode = 'LIVE_MANUAL' | 'LIVE_AUTO';
export type OrderExecutionPolicy = 'MARKET' | 'LIMIT_IOC' | 'LIMIT_BUFFER';
export type CapitalSizingMode = 'COMPOUNDING_PCT' | 'FIXED_CAPITAL_PCT' | 'FIXED_LOTS';

export type ZeroHeroState =
  | 'WAITING_FOR_EXPIRY'
  | 'WAITING_FOR_14_30'
  | 'CAPTURING_REFERENCES'
  | 'MONITORING_CE_PE'
  | 'ENTRY_SIGNAL_DETECTED'
  | 'ENTRY_ORDER_PENDING'
  | 'POSITION_OPEN'
  | 'COST_STOP_ACTIVE'
  | 'EXIT_ORDER_PENDING'
  | 'COMPLETED_SL'
  | 'COMPLETED_BE'
  | 'COMPLETED_TARGET'
  | 'COMPLETED_TIME_EXIT'
  | 'NO_TRADE'
  | 'BLOCKED'
  | 'RECONCILIATION_REQUIRED';

export type ExitReason =
  | 'SL'
  | 'COST_STOP_BE'
  | 'TARGET'
  | 'TIME_EXIT_15_15'
  | 'EMERGENCY_EXIT'
  | 'MANUAL_EXIT'
  | 'MANUAL_BROKER_EXIT';

export type ExecutionPurpose =
  | 'ENTRY'
  | 'INITIAL_SL'
  | 'BREAKEVEN_SL'
  | 'SL_EXIT'
  | 'COST_STOP_EXIT'
  | 'TARGET_EXIT'
  | 'TIME_EXIT'
  | 'EMERGENCY_EXIT'
  | 'MANUAL_EXIT';

export type OrderStatus = 'PENDING' | 'OPEN' | 'PARTIAL' | 'COMPLETE' | 'REJECTED' | 'CANCELLED';
export type BrokerOrderType = 'MKT' | 'LMT' | 'SL-LMT';

/**
 * Locked MAIN Strategy Constants (VS[0] from Zero_Hero_Nifty_Sensex_2024_2026.html).
 * Immutable at runtime — never altered by ordinary user settings.
 */
export const LOCKED_ZERO_HERO_RULES = Object.freeze({
  strategyVersion: 'VS[0]',
  referencePremium: Object.freeze({
    NIFTY: 20,
    SENSEX: 60,
  }),
  refMinMultiplier: 0.6, // NIFTY: 12, SENSEX: 36
  refMaxMultiplier: 1.5, // NIFTY: 30, SENSEX: 90
  triggerMultiplier: 1.75,
  initialSlMultiplier: 0.5,
  costStopActivationMultiplier: 2.0,
  targetMultiplier: 3.0,
  observationTimeIST: '14:29:00',
  entryDeadlineIST: '15:05:00',
  timeExitIST: '15:15:00',
  maxTradesPerIndexPerExpiry: 1,
  conservativeHistoricalSlPriority: true,
} as const);

export const TERMINAL_STATES: ReadonlySet<ZeroHeroState> = new Set<ZeroHeroState>([
  'COMPLETED_SL',
  'COMPLETED_BE',
  'COMPLETED_TARGET',
  'COMPLETED_TIME_EXIT',
  'NO_TRADE',
  'BLOCKED',
]);

export const VALID_STATE_TRANSITIONS: Record<ZeroHeroState, ReadonlyArray<ZeroHeroState>> = {
  WAITING_FOR_EXPIRY: ['WAITING_FOR_14_30', 'NO_TRADE', 'BLOCKED', 'RECONCILIATION_REQUIRED'],
  WAITING_FOR_14_30: ['CAPTURING_REFERENCES', 'NO_TRADE', 'BLOCKED', 'RECONCILIATION_REQUIRED'],
  CAPTURING_REFERENCES: ['MONITORING_CE_PE', 'NO_TRADE', 'BLOCKED', 'RECONCILIATION_REQUIRED'],
  MONITORING_CE_PE: ['ENTRY_SIGNAL_DETECTED', 'NO_TRADE', 'BLOCKED', 'RECONCILIATION_REQUIRED'],
  ENTRY_SIGNAL_DETECTED: ['ENTRY_ORDER_PENDING', 'NO_TRADE', 'BLOCKED', 'RECONCILIATION_REQUIRED'],
  ENTRY_ORDER_PENDING: [
    'POSITION_OPEN',
    'NO_TRADE',
    'BLOCKED',
    'EXIT_ORDER_PENDING',
    'RECONCILIATION_REQUIRED',
  ],
  POSITION_OPEN: [
    'COST_STOP_ACTIVE',
    'EXIT_ORDER_PENDING',
    'COMPLETED_SL',
    'COMPLETED_TARGET',
    'COMPLETED_TIME_EXIT',
    'RECONCILIATION_REQUIRED',
  ],
  COST_STOP_ACTIVE: [
    'EXIT_ORDER_PENDING',
    'COMPLETED_BE',
    'COMPLETED_TARGET',
    'COMPLETED_TIME_EXIT',
    'RECONCILIATION_REQUIRED',
  ],
  EXIT_ORDER_PENDING: [
    'COMPLETED_SL',
    'COMPLETED_BE',
    'COMPLETED_TARGET',
    'COMPLETED_TIME_EXIT',
    'BLOCKED',
    'RECONCILIATION_REQUIRED',
  ],
  COMPLETED_SL: [],
  COMPLETED_BE: [],
  COMPLETED_TARGET: [],
  COMPLETED_TIME_EXIT: [],
  NO_TRADE: [],
  BLOCKED: ['RECONCILIATION_REQUIRED'],
  RECONCILIATION_REQUIRED: [
    'WAITING_FOR_EXPIRY',
    'WAITING_FOR_14_30',
    'MONITORING_CE_PE',
    'POSITION_OPEN',
    'COST_STOP_ACTIVE',
    'COMPLETED_SL',
    'COMPLETED_BE',
    'COMPLETED_TARGET',
    'COMPLETED_TIME_EXIT',
    'NO_TRADE',
    'BLOCKED',
  ],
};

export function assertValidTransition(from: ZeroHeroState, to: ZeroHeroState): void {
  if (from === to) return;
  const allowed = VALID_STATE_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new Error(`Invalid Zero Hero state transition: ${from} -> ${to}`);
  }
}

export interface ZeroHeroConfig {
  strategyVersion: string;
  lockedRules: typeof LOCKED_ZERO_HERO_RULES;
  engineEnabled: boolean;
  executionMode: ExecutionMode;
  orderExecutionPolicy: OrderExecutionPolicy;
  maxQuoteStalenessMs: number;
  requireReconciledOnBoot: boolean;
  ambiguityResolutionPolicy: 'BLOCK_AND_AUDIT';
  participatingAccounts: AccountSlot[];
  updatedAt: string;
}

export interface ExpiryInstrumentMeta {
  index: ZeroHeroIndex;
  expiryDate: string; // YYYY-MM-DD
  exchange: 'NFO' | 'BFO';
  isShiftedHoliday: boolean;
  lotSize: number;
  tickSize: number;
  strikeInterval: number;
  source: string;
  verifiedAt: string;
}

export interface OptionContractQuote {
  index: ZeroHeroIndex;
  expiryDate: string;
  exchange: 'NFO' | 'BFO';
  contract: string;
  token: string;
  strike: number;
  side: OptionSide;
  ltp: number;
  lotSize: number;
  tickSize: number;
  timestampMs: number;
  source: string;
}

export interface ReferencePriceRecord {
  sessionId: number;
  index: ZeroHeroIndex;
  expiryDate: string;
  ceContract: string;
  ceStrike: number;
  ceToken: string;
  ceReferencePremium: number;
  ceTriggerPrice: number;
  peContract: string;
  peStrike: number;
  peToken: string;
  peReferencePremium: number;
  peTriggerPrice: number;
  lotSize: number;
  tickSize: number;
  marketDataSource: string;
  observedAt: string;
}

export interface OptionCandle {
  index: ZeroHeroIndex;
  token: string;
  contract: string;
  side: OptionSide;
  /** Candle start timestamp in Unix seconds (minute-aligned) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  isComplete: boolean;
}

export interface ZeroHeroSignalRecord {
  id: number;
  sessionId: number;
  index: ZeroHeroIndex;
  expiryDate: string;
  idempotencyKey: string;
  winningSide: OptionSide | 'AMBIGUOUS';
  contract: string | null;
  instrumentToken: string | null;
  strike: number | null;
  referencePremium: number | null;
  triggerPrice: number | null;
  signalCandleTime: string;
  signalCandleClose: number;
  nextCandleOpenRef: number | null;
  approvalStatus:
    | 'PENDING_MANUAL'
    | 'AUTO_APPROVED'
    | 'MANUALLY_APPROVED'
    | 'REJECTED'
    | 'AMBIGUOUS_BLOCKED';
  createdAt: string;
}

export interface ZeroHeroPositionRecord {
  id: number;
  sessionId: number;
  signalId: number;
  index: ZeroHeroIndex;
  expiryDate: string;
  accountSlot: AccountSlot;
  contract: string;
  instrumentToken: string;
  strike: number;
  optionSide: OptionSide;
  requestedQty: number;
  filledQty: number;
  openQty: number;
  avgEntryPrice: number;
  initialSlPrice: number;
  activeSlPrice: number;
  costStopActivationPrice: number;
  costStopActivated: boolean;
  costStopActivatedAt: string | null;
  targetPrice: number;
  exitPrice: number | null;
  exitReason: ExitReason | null;
  brokerageAndCharges: number;
  realizedPnl: number;
  status:
    | 'ENTRY_PENDING'
    | 'OPEN'
    | 'COST_STOP_ACTIVE'
    | 'CLOSING'
    | 'EXIT_PENDING'
    | 'CLOSED'
    | 'REJECTED'
    | 'RECONCILIATION_REQUIRED';
  initialSlPlaced?: boolean;
  initialSlQty?: number;
  openedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
}

export interface PositionTimelineEvent {
  id: number;
  positionId: number;
  eventType: string;
  price: number | null;
  quantity: number | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AccountExecutionRecord {
  id: number;
  sessionId: number;
  signalId: number | null;
  positionId: number | null;
  accountSlot: AccountSlot;
  index: ZeroHeroIndex;
  executionMode: ExecutionMode;
  intentId: string;
  purpose: ExecutionPurpose;
  side: 'BUY' | 'SELL';
  contract: string;
  requestedQty: number;
  filledQty: number;
  avgFillPrice: number | null;
  brokerOrderId: string | null;
  orderStatus: OrderStatus;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ZeroHeroSessionRecord {
  id: number;
  index: ZeroHeroIndex;
  expiryDate: string;
  expiryId: number | null;
  state: ZeroHeroState;
  winningSide: OptionSide | null;
  tradeCount: number;
  blockedReason: string | null;
  lastProcessedCandleTs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ZeroHeroDailyResult {
  tradeDate: string;
  index: ZeroHeroIndex;
  expiryDate: string;
  accountSlot: 0 | AccountSlot;
  dayStatus: 'PROFIT' | 'LOSS' | 'BLOCKED' | 'NO_TRADE';
  tradesCount: number;
  winCount: number;
  lossCount: number;
  netPnl: number;
  note?: string;
}

export interface ZeroHeroAuditEvent {
  eventId: string;
  index: ZeroHeroIndex | null;
  expiryDate: string | null;
  accountSlot: AccountSlot | null;
  severity: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
  source: string;
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface CapitalSizingConfig {
  sizingMode: CapitalSizingMode;
  capitalUsedPct: number;
  fixedStartingCapital: number;
  fixedLots: number;
  reservedMarginPct: number;
  confirmed: boolean;
  sessionLocked: boolean;
  sessionLockReason: string | null;
}

export interface BrokerAccountSnapshot {
  accountSlot: AccountSlot;
  connected: boolean;
  executionEnabled: boolean;
  availableMargin: number;
  maskedClientId: string | null;
}

export interface BrokerOrderRequest {
  accountSlot: AccountSlot;
  clientIntentId: string;
  exchange: 'NFO' | 'BFO';
  contract: string;
  token: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  policy: OrderExecutionPolicy;
  orderType?: BrokerOrderType;
  limitPrice?: number;
  triggerPrice?: number;
  referencePrice?: number;
}

export interface BrokerOrderResponse {
  accepted: boolean;
  brokerOrderId: string | null;
  status: OrderStatus;
  filledQty: number;
  avgFillPrice: number | null;
  rejectionReason: string | null;
}

export interface BrokerPositionSnapshot {
  accountSlot: AccountSlot;
  contract: string;
  token: string;
  netQty: number;
  avgPrice: number;
  dayBuyAvgPrice?: number;
  daySellAvgPrice?: number;
}

export interface BrokerOpenOrderSnapshot {
  accountSlot: AccountSlot;
  brokerOrderId: string;
  clientIntentId?: string;
  contract: string;
  side: 'BUY' | 'SELL';
  orderType?: BrokerOrderType;
  limitPrice?: number | null;
  triggerPrice?: number | null;
  requestedQty: number;
  filledQty: number;
  avgFillPrice: number | null;
  status: OrderStatus;
  rejectionReason?: string | null;
}

export interface BrokerTradeSnapshot {
  accountSlot: AccountSlot;
  brokerOrderId: string;
  contract: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  timestamp?: string;
}

export interface IBrokerExecutionAdapter {
  getAccountSnapshots(): Promise<BrokerAccountSnapshot[]>;
  placeOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse>;
  cancelOrder(accountSlot: AccountSlot, brokerOrderId: string): Promise<{ cancelled: boolean; reason?: string }>;
  getOrderStatus(accountSlot: AccountSlot, brokerOrderId: string): Promise<BrokerOpenOrderSnapshot | null>;
  getOpenPositions(accountSlot: AccountSlot): Promise<BrokerPositionSnapshot[]>;
  getOpenOrders(accountSlot: AccountSlot): Promise<BrokerOpenOrderSnapshot[]>;
  getTradeBook?(accountSlot: AccountSlot): Promise<BrokerTradeSnapshot[]>;
  getLiveQuote?(accountSlot: AccountSlot, exchange: 'NFO' | 'BFO', token: string): Promise<number | null>;
}

export type ZeroHeroWsEventType =
  | 'ZERO_HERO_STATUS'
  | 'ZERO_HERO_EXPIRY'
  | 'ZERO_HERO_REFERENCE'
  | 'ZERO_HERO_CANDLE'
  | 'ZERO_HERO_SIGNAL'
  | 'ZERO_HERO_POSITION'
  | 'ZERO_HERO_RISK'
  | 'ZERO_HERO_EXECUTION'
  | 'ZERO_HERO_EXIT'
  | 'ZERO_HERO_AUDIT';

export interface ZeroHeroWsEnvelope {
  type: ZeroHeroWsEventType;
  eventId: string;
  timestamp: string;
  index?: ZeroHeroIndex;
  expiryDate?: string;
  accountSlot?: AccountSlot;
  payload: unknown;
}

/**
 * Helper to format a Date or epoch ms into IST date (YYYY-MM-DD) and time (HH:mm:ss).
 */
export function getISTDateTimeParts(date: Date = new Date()): {
  dateStr: string;
  timeStr: string;
  minutesOfDay: number;
} {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const y = get('year');
  const m = get('month');
  const d = get('day');
  const hh = Number(get('hour')) % 24;
  const mm = Number(get('minute'));
  const ss = Number(get('second'));
  return {
    dateStr: `${y}-${m}-${d}`,
    timeStr: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`,
    minutesOfDay: hh * 60 + mm,
  };
}
