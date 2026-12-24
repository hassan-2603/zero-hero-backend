import crypto from 'node:crypto';
import { AccountOrderRateLimiter } from '../../zebu/orderRateLimiter.js';
import { AccountExecutionDispatcher } from './accountExecutionDispatcher.js';
import { CandleProcessor } from './candleProcessor.js';
import { EntrySignalService } from './entrySignalService.js';
import { AccountExecutionLocks } from './executionLocks.js';
import { ExitManager } from './exitManager.js';
import { ExpiryResolver } from './expiryResolver.js';
import { PositionManager } from './positionManager.js';
import { ReconciliationService } from './reconciliationService.js';
import { ReferencePriceService } from './referencePriceService.js';
import { evaluateLiveTickRisk } from './riskManager.js';
import { SlOrderManager } from './slOrderManager.js';
import type { IZeroHeroRepository } from './zeroHeroRepository.js';
import {
  assertValidTransition,
  getISTDateTimeParts,
  TERMINAL_STATES,
  type AccountSlot,
  type ExitReason,
  type ExpiryInstrumentMeta,
  type IBrokerExecutionAdapter,
  type OptionCandle,
  type OptionContractQuote,
  type ReferencePriceRecord,
  type ZeroHeroIndex,
  type ZeroHeroPositionRecord,
  type ZeroHeroSessionRecord,
  type ZeroHeroSignalRecord,
  type ZeroHeroState,
  type ZeroHeroWsEnvelope,
  type ZeroHeroWsEventType,
} from './zeroHeroTypes.js';

export interface ZeroHeroEngineDeps {
  repo: IZeroHeroRepository;
  expiryResolver: ExpiryResolver;
  broker: IBrokerExecutionAdapter;
  onBroadcast?: (event: ZeroHeroWsEnvelope) => void;
  rateLimitMinIntervalMs?: number;
  pollIntervalMs?: number;
}

/**
 * Isolated Zero Hero Strategy Engine for NIFTY and SENSEX.
 * - Independent state machines per index (one never blocks or alters the other).
 * - Defaults to STOPPED and PAPER mode until explicitly authorized.
 * - Enforces restart reconciliation before permitting new entries.
 */
export class ZeroHeroEngine {
  private readonly referenceService = new ReferencePriceService();
  private readonly candleProcessor = new CandleProcessor();
  private readonly entrySignalService = new EntrySignalService();
  private readonly positionManager = new PositionManager();
  private readonly locks = new AccountExecutionLocks();
  private readonly rateLimiter: AccountOrderRateLimiter;
  private readonly slOrderManager: SlOrderManager;
  private readonly exitManager: ExitManager;
  private readonly dispatcher: AccountExecutionDispatcher;
  private readonly reconciliationService: ReconciliationService;

  private readonly sessions = new Map<ZeroHeroIndex, ZeroHeroSessionRecord>();
  private readonly expiries = new Map<ZeroHeroIndex, ExpiryInstrumentMeta>();
  private readonly references = new Map<ZeroHeroIndex, ReferencePriceRecord>();
  private readonly liveOptionLtp = new Map<string, number>();
  private readonly minuteBuffer = new Map<string, { ce?: OptionCandle; pe?: OptionCandle }>();
  private bootReconciled = false;

  constructor(private readonly deps: ZeroHeroEngineDeps) {
    this.rateLimiter = new AccountOrderRateLimiter(deps.rateLimitMinIntervalMs ?? 115);
    this.slOrderManager = new SlOrderManager({
      rateLimiter: this.rateLimiter,
      locks: this.locks,
      repo: deps.repo,
      pollIntervalMs: deps.pollIntervalMs ?? 200,
    });
    this.exitManager = new ExitManager({
      locks: this.locks,
      rateLimiter: this.rateLimiter,
      repo: deps.repo,
      cancelPollMs: deps.pollIntervalMs ?? 150,
      retryBackoffMs: deps.pollIntervalMs !== undefined ? deps.pollIntervalMs : 1000,
      confirmPollMs: deps.pollIntervalMs ?? 250,
    });
    this.dispatcher = new AccountExecutionDispatcher(this.rateLimiter);
    this.reconciliationService = new ReconciliationService(this.locks);
  }

  getExecutionLocks(): AccountExecutionLocks {
    return this.locks;
  }

  getSlOrderManager(): SlOrderManager {
    return this.slOrderManager;
  }

  onOrderUpdateBurst(): void {
    this.reconciliationService.scheduleDebouncedReconcile(() => this.reconcileNow(), 1000);
  }

  private emit(
    type: ZeroHeroWsEventType,
    payload: unknown,
    meta?: { index?: ZeroHeroIndex; expiryDate?: string; accountSlot?: AccountSlot }
  ): void {
    this.deps.onBroadcast?.({
      type,
      eventId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      index: meta?.index,
      expiryDate: meta?.expiryDate,
      accountSlot: meta?.accountSlot,
      payload,
    });
  }

  private async audit(
    severity: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR',
    source: string,
    message: string,
    meta?: {
      index?: ZeroHeroIndex;
      expiryDate?: string;
      accountSlot?: AccountSlot;
      payload?: Record<string, unknown>;
    }
  ): Promise<void> {
    const entry = await this.deps.repo.appendAuditLog({
      index: meta?.index ?? null,
      expiryDate: meta?.expiryDate ?? null,
      accountSlot: meta?.accountSlot ?? null,
      severity,
      source,
      message,
      payload: meta?.payload ?? {},
    });
    this.emit('ZERO_HERO_AUDIT', entry, {
      index: meta?.index,
      expiryDate: meta?.expiryDate,
      accountSlot: meta?.accountSlot,
    });
  }

  private async transitionSession(
    session: ZeroHeroSessionRecord,
    nextState: ZeroHeroState,
    extra?: Partial<Pick<ZeroHeroSessionRecord, 'winningSide' | 'tradeCount' | 'blockedReason'>>
  ): Promise<ZeroHeroSessionRecord> {
    assertValidTransition(session.state, nextState);
    const updated = await this.deps.repo.updateSession({
      ...session,
      ...extra,
      state: nextState,
    });
    this.sessions.set(updated.index, updated);
    this.emit('ZERO_HERO_STATUS', updated, {
      index: updated.index,
      expiryDate: updated.expiryDate,
    });
    return updated;
  }

  /**
   * Restart Recovery Sequence:
   * 1. Load persisted sessions & references.
   * 2. Reconcile all 4 accounts against broker open positions.
   * 3. Reconstruct SL / cost-stop / target state.
   * 4. Never auto-enable LIVE_AUTO on boot.
   */
  async initializeAndRecover(): Promise<{ reconciled: boolean; discrepancies: string[] }> {
    const persistedExpiries = await this.deps.repo.getLatestExpiries();
    for (const e of persistedExpiries) {
      if (!this.expiries.has(e.index)) {
        this.expiries.set(e.index, e);
      }
    }

    const persistedSessions = await this.deps.repo.getActiveSessions();
    for (const s of persistedSessions) {
      this.sessions.set(s.index, s);
    }

    const persistedRefs = await this.deps.repo.getReferencePrices();
    for (const r of persistedRefs) {
      const activeSess = this.sessions.get(r.index);
      if (activeSess && r.expiryDate === activeSess.expiryDate && !this.references.has(r.index)) {
        this.references.set(r.index, r);
      }
    }

    const result = await this.reconcileNow();
    this.bootReconciled = result.ok;
    const discrepancies = result.accountReports.flatMap((r) => r.discrepancies);
    return { reconciled: result.ok, discrepancies };
  }

  async reconcileNow() {
    const openPositions = await this.deps.repo.getOpenPositions();
    const report = await this.reconciliationService.reconcileAllAccounts({
      persistedPositions: openPositions,
      broker: this.deps.broker,
    });

    const config = await this.deps.repo.getConfig();
    for (const accRep of report.accountReports) {
      for (const pos of accRep.updatedPositions) {
        let finalPos = pos;
        await this.deps.repo.upsertPosition(finalPos);

        // Post-fill safety net (exact same as NIFTY_INTRADAY): if an OPEN position has not yet
        // had its one-time initial -50% SL-LMT placed (e.g. a BUY slice was still settling right after entry),
        // place it now once all BUY orders are complete. Never re-places if manually cancelled on MYNT.
        if (
          finalPos.status === 'OPEN' &&
          !finalPos.initialSlPlaced &&
          !finalPos.costStopActivated &&
          finalPos.openQty > 0
        ) {
          const expiry = this.expiries.get(finalPos.index);
          const exchange = expiry?.exchange ?? (finalPos.index === 'SENSEX' ? 'BFO' : 'NFO');
          const lotSize = expiry?.lotSize ?? (finalPos.index === 'SENSEX' ? 20 : 65);
          const tickSize = expiry?.tickSize ?? 0.05;
          const slRes = await this.slOrderManager.placeInitialSlIfReady({
            position: finalPos,
            exchange,
            lotSize,
            tickSize,
            executionMode: config.executionMode,
            broker: this.deps.broker,
          });
          if (slRes.placed) {
            finalPos = slRes.position;
          }
        }

        this.emit('ZERO_HERO_POSITION', finalPos, {
          index: finalPos.index,
          expiryDate: finalPos.expiryDate,
          accountSlot: finalPos.accountSlot,
        });

        if (finalPos.status === 'CLOSED') {
          const remainingForIndex = (await this.deps.repo.getOpenPositions()).filter(
            (p) => p.index === finalPos.index && p.sessionId === finalPos.sessionId && p.openQty > 0
          );
          const sess = this.sessions.get(finalPos.index);
          if (sess && remainingForIndex.length === 0 && !TERMINAL_STATES.has(sess.state)) {
            const terminal: ZeroHeroState =
              finalPos.exitReason === 'SL'
                ? 'COMPLETED_SL'
                : finalPos.exitReason === 'COST_STOP_BE'
                  ? 'COMPLETED_BE'
                  : finalPos.exitReason === 'TARGET'
                    ? 'COMPLETED_TARGET'
                    : 'COMPLETED_TIME_EXIT';
            await this.transitionSession(sess, terminal);
            await this.recordDailySummary(sess);
          }
        }
      }
    }

    this.bootReconciled = report.ok;
    await this.audit(
      report.ok ? 'SUCCESS' : 'WARN',
      'Reconciliation',
      report.ok
        ? 'All 4 accounts reconciled with broker state.'
        : `Reconciliation discrepancies detected: ${report.accountReports
            .flatMap((r) => r.discrepancies)
            .join('; ')}`
    );
    return report;
  }

  async evaluateExpiryForDate(index: ZeroHeroIndex, istDateStr: string): Promise<ZeroHeroSessionRecord | null> {
    const resolved = await this.deps.expiryResolver.resolveForDate(index, istDateStr);
    if (resolved.expiry) {
      const expiryId = await this.deps.repo.upsertExpiry(resolved.expiry);
      this.expiries.set(index, resolved.expiry);
      this.emit('ZERO_HERO_EXPIRY', resolved, {
        index,
        expiryDate: resolved.expiry.expiryDate,
      });

      if (resolved.eligible) {
        const session = await this.deps.repo.getOrCreateSession(
          index,
          resolved.expiry.expiryDate,
          expiryId
        );
        this.sessions.set(index, session);
        await this.audit('INFO', 'ExpiryResolver', resolved.reason, {
          index,
          expiryDate: resolved.expiry.expiryDate,
        });
        return session;
      }
    }

    await this.audit('INFO', 'ExpiryResolver', resolved.reason, { index });
    return null;
  }

  /**
   * 14:30 IST Reference Price Capture (Observation ONLY — zero orders placed).
   */
  async capture1430References(params: {
    index: ZeroHeroIndex;
    underlyingSpot: number;
    chainQuotes: OptionContractQuote[];
    observedAt: Date;
  }): Promise<{ ok: boolean; record: ReferencePriceRecord | null; reason?: string }> {
    const { index, underlyingSpot, chainQuotes, observedAt } = params;
    const session = this.sessions.get(index);
    const expiry = this.expiries.get(index);
    const config = await this.deps.repo.getConfig();

    if (!session || !expiry) {
      return { ok: false, record: null, reason: `No eligible expiry session for ${index}.` };
    }

    if (TERMINAL_STATES.has(session.state) || session.tradeCount >= 1) {
      return {
        ok: false,
        record: null,
        reason: `Session for ${index} (${session.expiryDate}) is already in ${session.state}.`,
      };
    }

    const existingRef = this.references.get(index);
    if (session.state !== 'WAITING_FOR_14_30' || existingRef) {
      return {
        ok: Boolean(existingRef),
        record: existingRef ?? null,
        reason: `References already captured for ${index} (${session.expiryDate}, state=${session.state}).`,
      };
    }

    const capturing = await this.transitionSession(session, 'CAPTURING_REFERENCES');
    const captured = this.referenceService.captureAt1430({
      sessionId: capturing.id,
      index,
      expiry,
      underlyingSpot,
      chainQuotes,
      observedAt,
      maxStalenessMs: config.maxQuoteStalenessMs,
    });

    if (!captured.ok || !captured.record) {
      await this.transitionSession(capturing, 'BLOCKED', {
        blockedReason: captured.failureReason ?? 'Reference capture failed.',
      });
      await this.audit('ERROR', 'ReferencePriceService', captured.failureReason ?? 'Capture failed', {
        index,
        expiryDate: expiry.expiryDate,
      });
      return { ok: false, record: null, reason: captured.failureReason };
    }

    await this.deps.repo.saveReferencePrices(captured.record);
    this.references.set(index, captured.record);
    await this.transitionSession(capturing, 'MONITORING_CE_PE');

    this.emit('ZERO_HERO_REFERENCE', captured.record, {
      index,
      expiryDate: expiry.expiryDate,
    });
    await this.audit(
      'SUCCESS',
      'ReferencePriceService',
      `${index} 14:30 refs captured: CE ${captured.record.ceContract} @ ₹${captured.record.ceReferencePremium} (Trig ₹${captured.record.ceTriggerPrice}), PE ${captured.record.peContract} @ ₹${captured.record.peReferencePremium} (Trig ₹${captured.record.peTriggerPrice}).`,
      { index, expiryDate: expiry.expiryDate }
    );

    return { ok: true, record: captured.record };
  }

  /**
   * Processes completed 1-minute option candles for CE and PE.
   */
  async onCompletedOptionCandle(candle: OptionCandle, nowMs = Date.now()): Promise<void> {
    const session = this.sessions.get(candle.index);
    const ref = this.references.get(candle.index);
    const config = await this.deps.repo.getConfig();

    if (!session || !ref) return;
    if (session.state !== 'MONITORING_CE_PE') return;
    if (!config.engineEnabled) return;
    if (config.requireReconciledOnBoot && !this.bootReconciled) {
      await this.audit(
        'WARN',
        'ZeroHeroEngine',
        `Skipping signal evaluation for ${candle.index}: boot reconciliation not yet verified.`,
        { index: candle.index, expiryDate: session.expiryDate }
      );
      return;
    }

    const expectedToken = candle.side === 'CE' ? ref.ceToken : ref.peToken;
    const validation = this.candleProcessor.validateAndAccept({
      candle,
      expectedIndex: candle.index,
      expectedToken,
      expectedSide: candle.side,
      nowMs,
      maxDelayMs: config.maxQuoteStalenessMs * 12, // allow up to 60s default candle delivery
    });

    if (!validation.accepted) {
      return;
    }

    this.liveOptionLtp.set(candle.token, candle.close);
    this.emit('ZERO_HERO_CANDLE', candle, {
      index: candle.index,
      expiryDate: session.expiryDate,
    });

    // Buffer CE and PE candles for the same minute to detect simultaneous triggers deterministically
    const minuteKey = `${candle.index}:${candle.time}`;
    const bucket = this.minuteBuffer.get(minuteKey) ?? {};
    if (candle.side === 'CE') bucket.ce = candle;
    if (candle.side === 'PE') bucket.pe = candle;
    this.minuteBuffer.set(minuteKey, bucket);

    // Evaluate once both CE and PE candles for this minute are present (or if one side triggered)
    if (!bucket.ce || !bucket.pe) return;

    const outcome = this.entrySignalService.evaluateCompletedMinute({
      reference: ref,
      ceCandle: bucket.ce,
      peCandle: bucket.pe,
      alreadyLockedSide: session.winningSide,
    });

    if (outcome.kind === 'DEADLINE_PASSED') {
      await this.markNoTradeAtDeadline(candle.index);
      return;
    }

    if (outcome.kind === 'AMBIGUOUS_SIMULTANEOUS_SIGNAL') {
      await this.deps.repo.saveSignalIdempotent({
        sessionId: session.id,
        index: candle.index,
        expiryDate: session.expiryDate,
        idempotencyKey: outcome.idempotencyKey,
        winningSide: 'AMBIGUOUS',
        contract: null,
        instrumentToken: null,
        strike: null,
        referencePremium: null,
        triggerPrice: null,
        signalCandleTime: new Date((candle.time + 60) * 1000).toISOString(),
        signalCandleClose: candle.close,
        nextCandleOpenRef: null,
        approvalStatus: 'AMBIGUOUS_BLOCKED',
      });
      await this.transitionSession(session, 'BLOCKED', {
        blockedReason: outcome.reason,
      });
      await this.audit('WARN', 'EntrySignalService', outcome.reason, {
        index: candle.index,
        expiryDate: session.expiryDate,
      });
      return;
    }

    if (outcome.kind !== 'SIGNAL') return;

    const approvalStatus =
      config.executionMode === 'LIVE_MANUAL' ? 'PENDING_MANUAL' : 'AUTO_APPROVED';

    const { signal, inserted } = await this.deps.repo.saveSignalIdempotent({
      sessionId: session.id,
      index: candle.index,
      expiryDate: session.expiryDate,
      idempotencyKey: outcome.idempotencyKey,
      winningSide: outcome.winningSide,
      contract: outcome.contract,
      instrumentToken: outcome.token,
      strike: outcome.strike,
      referencePremium: outcome.referencePremium,
      triggerPrice: outcome.triggerPrice,
      signalCandleTime: new Date((outcome.signalCandle.time + 60) * 1000).toISOString(),
      signalCandleClose: outcome.signalCandle.close,
      nextCandleOpenRef: outcome.signalCandle.close,
      approvalStatus,
    });

    if (!inserted) {
      return; // DB-level idempotency prevented duplicate signal
    }

    // Lock winning side immediately so the opposing option can never trigger
    const detectedSession = await this.transitionSession(session, 'ENTRY_SIGNAL_DETECTED', {
      winningSide: outcome.winningSide,
      tradeCount: 1,
    });

    this.emit('ZERO_HERO_SIGNAL', signal, {
      index: candle.index,
      expiryDate: session.expiryDate,
    });
    await this.audit(
      'SUCCESS',
      'EntrySignalService',
      `${candle.index} ${outcome.winningSide} signal confirmed (${outcome.contract} close ₹${outcome.signalCandle.close} >= trigger ₹${outcome.triggerPrice}). Opposing option locked.`,
      { index: candle.index, expiryDate: session.expiryDate }
    );

    if (config.executionMode === 'LIVE_MANUAL') {
      await this.audit(
        'INFO',
        'ZeroHeroEngine',
        `LIVE_MANUAL mode active: awaiting explicit human approval for ${outcome.contract}.`,
        { index: candle.index, expiryDate: session.expiryDate }
      );
      return;
    }

    await this.executeApprovedSignal(detectedSession, signal, outcome.signalCandle.close);
  }

  /**
   * Executes an approved signal (AUTO in LIVE_AUTO/PAPER, or operator-approved in LIVE_MANUAL)
   * across all eligible connected & enabled Zebu accounts in parallel.
   */
  async executeApprovedSignal(
    session: ZeroHeroSessionRecord,
    signal: ZeroHeroSignalRecord,
    nextCandleOpenRef: number
  ): Promise<void> {
    const config = await this.deps.repo.getConfig();
    const capitalConfig = await this.deps.repo.getCapitalConfig();
    const expiry = this.expiries.get(session.index);
    const ref = this.references.get(session.index);

    if (!expiry || !ref || !signal.contract || !signal.instrumentToken || signal.winningSide === 'AMBIGUOUS') {
      return;
    }

    const pendingSession = await this.transitionSession(session, 'ENTRY_ORDER_PENDING');

    const outcomes = await this.dispatcher.dispatchParallelEntry({
      signal,
      exchange: expiry.exchange,
      officialLotSize: expiry.lotSize,
      tickSize: expiry.tickSize,
      sizingPremium: nextCandleOpenRef,
      executionMode: config.executionMode,
      policy: config.orderExecutionPolicy,
      capitalConfig,
      participatingAccounts: config.participatingAccounts,
      broker: this.deps.broker,
      locks: this.locks,
    });

    let anyOpen = false;
    const nowIso = new Date().toISOString();

    for (const outcome of outcomes) {
      if (outcome.skipped || !outcome.execution) {
        await this.audit(
          'INFO',
          'AccountDispatcher',
          `Acc ${outcome.accountSlot} skipped: ${outcome.skippedReason ?? 'ineligible'}`,
          {
            index: session.index,
            expiryDate: session.expiryDate,
            accountSlot: outcome.accountSlot,
          }
        );
        continue;
      }

      const { execution } = await this.deps.repo.saveExecutionIdempotent(outcome.execution);
      this.emit('ZERO_HERO_EXECUTION', execution, {
        index: session.index,
        expiryDate: session.expiryDate,
        accountSlot: outcome.accountSlot,
      });

      if (execution.orderStatus === 'REJECTED') {
        await this.audit(
          'ERROR',
          'AccountDispatcher',
          `Acc ${outcome.accountSlot} entry rejected: ${execution.rejectionReason}`,
          {
            index: session.index,
            expiryDate: session.expiryDate,
            accountSlot: outcome.accountSlot,
          }
        );
        continue;
      }

      // Create independent per-account position record
      let position = await this.deps.repo.upsertPosition({
        sessionId: session.id,
        signalId: signal.id,
        index: session.index,
        expiryDate: session.expiryDate,
        accountSlot: outcome.accountSlot,
        contract: signal.contract,
        instrumentToken: signal.instrumentToken,
        strike: signal.strike ?? 0,
        optionSide: signal.winningSide,
        requestedQty: execution.requestedQty,
        filledQty: 0,
        openQty: 0,
        avgEntryPrice: 0,
        initialSlPrice: 0,
        activeSlPrice: 0,
        costStopActivationPrice: 0,
        costStopActivated: false,
        costStopActivatedAt: null,
        targetPrice: 0,
        exitPrice: null,
        exitReason: null,
        brokerageAndCharges: 0,
        realizedPnl: 0,
        status: 'ENTRY_PENDING',
        openedAt: null,
        closedAt: null,
        updatedAt: nowIso,
      });

      let fillQty = execution.filledQty;
      let fillPrice = execution.avgFillPrice;

      // Fallback: if exchange fill took slightly longer than SingleOrdHist poll, confirm via PositionBook
      if (fillQty === 0) {
        for (let check = 0; check < 3 && fillQty === 0; check += 1) {
          await new Promise((r) => setTimeout(r, 1000));
          const resolved = await this.slOrderManager.resolveWeightedAvgBuyPrice(
            this.deps.broker,
            outcome.accountSlot,
            signal.contract,
            nextCandleOpenRef
          );
          if (resolved.liveNetQty > 0 && resolved.avgBuyPrice > 0) {
            fillQty = resolved.liveNetQty;
            fillPrice = resolved.avgBuyPrice;
          }
        }
      }

      if (fillQty > 0 && fillPrice !== null) {
        position = this.positionManager.applyEntryFill(
          position,
          fillQty,
          fillPrice,
          nowIso
        );
        position = await this.deps.repo.upsertPosition(position);
        await this.deps.repo.appendPositionEvent({
          positionId: position.id,
          eventType: 'ENTRY_FILL',
          price: fillPrice,
          quantity: fillQty,
          details: {
            brokerOrderId: execution.brokerOrderId,
            initialSl: position.initialSlPrice,
            costStopActivation: position.costStopActivationPrice,
            target: position.targetPrice,
          },
        });
        anyOpen = true;

        // Place one-time initial exchange SL-LMT (-50%) once ALL BUY slices settle.
        // Retries up to 15x (1s apart in prod) if any BUY slice is still OPEN/PENDING/PARTIAL.
        const slRetryDelayMs = this.deps.pollIntervalMs ?? 1000;
        for (let slAttempt = 1; slAttempt <= 15; slAttempt += 1) {
          const slRes = await this.slOrderManager.placeInitialSlIfReady({
            position,
            exchange: expiry.exchange,
            lotSize: expiry.lotSize,
            tickSize: expiry.tickSize,
            executionMode: config.executionMode,
            broker: this.deps.broker,
          });
          if (slRes.placed) {
            position = slRes.position;
            await this.audit(
              'SUCCESS',
              'SlOrderManager',
              `Acc ${position.accountSlot} ${position.contract}: Initial -50% MYNT SL-LMT placed in ${slRes.executions.length} slice(s) (qty=${position.openQty}, avg=₹${position.avgEntryPrice}, trig=₹${position.initialSlPrice}).`,
              {
                index: session.index,
                expiryDate: session.expiryDate,
                accountSlot: position.accountSlot,
              }
            );
            break;
          }
          if (!slRes.skippedReason?.startsWith('PRE_SL_BLOCKED')) {
            break;
          }
          if (slAttempt < 15 && slRetryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, slRetryDelayMs));
          }
        }
      }

      this.emit('ZERO_HERO_POSITION', position, {
        index: session.index,
        expiryDate: session.expiryDate,
        accountSlot: outcome.accountSlot,
      });
    }

    if (anyOpen) {
      await this.transitionSession(pendingSession, 'POSITION_OPEN');
    }
  }

  /**
   * Chronological live option tick evaluation for SL, 2x Cost-Stop, and 3x Target
   * independently for every open account position matching the token.
   */
  async onOptionTick(token: string, ltp: number, nowIso = new Date().toISOString()): Promise<void> {
    if (!Number.isFinite(ltp) || ltp <= 0) return;
    this.liveOptionLtp.set(token, ltp);

    const openPositions = (await this.deps.repo.getOpenPositions()).filter(
      (p) => p.instrumentToken === token && p.openQty > 0
    );
    if (openPositions.length === 0) return;

    const config = await this.deps.repo.getConfig();

    for (const pos of openPositions) {
      const action = evaluateLiveTickRisk(pos, ltp);
      if (action.kind === 'NONE') continue;

      if (action.kind === 'ACTIVATE_COST_STOP') {
        const expiry = this.expiries.get(pos.index);
        const exchange = expiry?.exchange ?? (pos.index === 'SENSEX' ? 'BFO' : 'NFO');
        const lotSize = expiry?.lotSize ?? (pos.index === 'SENSEX' ? 20 : 65);
        const tickSize = expiry?.tickSize ?? 0.05;

        const swap = await this.slOrderManager.executeBreakevenSwap({
          position: pos,
          exchange,
          lotSize,
          tickSize,
          executionMode: config.executionMode,
          broker: this.deps.broker,
          nowIso,
        });

        if (swap.swapped) {
          await this.deps.repo.appendPositionEvent({
            positionId: swap.position.id,
            eventType: 'COST_STOP_ACTIVATED',
            price: ltp,
            quantity: swap.position.openQty,
            details: {
              newSlPrice: swap.position.activeSlPrice,
              cancelledOldSlCount: swap.cancelledOldSlCount,
              placedBeSlices: swap.placedBeSlices,
            },
          });
          this.emit('ZERO_HERO_RISK', swap.position, {
            index: swap.position.index,
            expiryDate: swap.position.expiryDate,
            accountSlot: swap.position.accountSlot,
          });
          await this.audit(
            'SUCCESS',
            'SlOrderManager',
            `Acc ${swap.position.accountSlot} ${swap.position.contract}: 2x reached (₹${ltp}); cancelled ${swap.cancelledOldSlCount} old SL(s) and placed ${swap.placedBeSlices} Breakeven SL-LMT slice(s) at ₹${swap.position.activeSlPrice}.`,
            {
              index: swap.position.index,
              expiryDate: swap.position.expiryDate,
              accountSlot: swap.position.accountSlot,
            }
          );

          const session = this.sessions.get(swap.position.index);
          if (session && session.state === 'POSITION_OPEN') {
            await this.transitionSession(session, 'COST_STOP_ACTIVE');
          }
        }
        continue;
      }

      if (action.kind === 'EXIT') {
        await this.exitSinglePosition(
          pos,
          action.exitReason,
          config.executionMode,
          config.orderExecutionPolicy,
          ltp
        );
      }
    }
  }

  private async exitSinglePosition(
    pos: ZeroHeroPositionRecord,
    exitReason: ExitReason,
    executionMode: 'LIVE_MANUAL' | 'LIVE_AUTO',
    policy: 'MARKET' | 'LIMIT_IOC' | 'LIMIT_BUFFER',
    referencePrice?: number
  ): Promise<void> {
    const expiry = this.expiries.get(pos.index);
    const exchange = expiry?.exchange ?? (pos.index === 'SENSEX' ? 'BFO' : 'NFO');
    const lotSize = expiry?.lotSize ?? (pos.index === 'SENSEX' ? 20 : 65);
    const tickSize = expiry?.tickSize ?? 0.05;

    const result = await this.exitManager.executeExitForPosition({
      position: pos,
      exchange,
      exitReason,
      executionMode,
      policy,
      broker: this.deps.broker,
      lotSize,
      tickSize,
      referencePrice,
    });

    if (result.duplicatePrevented) return;

    await this.deps.repo.upsertPosition(result.position);
    if (result.execution) {
      const { execution } = await this.deps.repo.saveExecutionIdempotent(result.execution);
      this.emit('ZERO_HERO_EXECUTION', execution, {
        index: pos.index,
        expiryDate: pos.expiryDate,
        accountSlot: pos.accountSlot,
      });
    }

    await this.deps.repo.appendPositionEvent({
      positionId: result.position.id,
      eventType: `EXIT_${exitReason}`,
      price: result.position.exitPrice,
      quantity: pos.openQty - result.position.openQty,
      details: { needsEscalation: result.needsEscalation, reason: result.escalationReason },
    });

    this.emit('ZERO_HERO_EXIT', result.position, {
      index: pos.index,
      expiryDate: pos.expiryDate,
      accountSlot: pos.accountSlot,
    });

    await this.audit(
      result.needsEscalation ? 'ERROR' : 'SUCCESS',
      'ExitManager',
      result.needsEscalation
        ? result.escalationReason ?? `Exit escalation for Acc ${pos.accountSlot}`
        : `Acc ${pos.accountSlot} ${pos.contract} exited (${exitReason}) @ ₹${result.position.exitPrice} | Realized P&L: ₹${result.position.realizedPnl.toFixed(2)}`,
      {
        index: pos.index,
        expiryDate: pos.expiryDate,
        accountSlot: pos.accountSlot,
      }
    );

    // Check if all positions for this index session are now closed
    const remainingForIndex = (await this.deps.repo.getOpenPositions()).filter(
      (p) => p.index === pos.index && p.sessionId === pos.sessionId && p.openQty > 0
    );
    const session = this.sessions.get(pos.index);
    if (session && remainingForIndex.length === 0 && !TERMINAL_STATES.has(session.state)) {
      const terminal: ZeroHeroState =
        exitReason === 'SL'
          ? 'COMPLETED_SL'
          : exitReason === 'COST_STOP_BE'
            ? 'COMPLETED_BE'
            : exitReason === 'TARGET'
              ? 'COMPLETED_TARGET'
              : 'COMPLETED_TIME_EXIT';
      await this.transitionSession(session, terminal);
      await this.recordDailySummary(session);
    }
  }

  async markNoTradeAtDeadline(index: ZeroHeroIndex): Promise<void> {
    const session = this.sessions.get(index);
    if (!session) return;
    if (session.state !== 'MONITORING_CE_PE' && session.state !== 'WAITING_FOR_14_30') return;

    await this.transitionSession(session, 'NO_TRADE');
    await this.deps.repo.upsertDailyResult({
      tradeDate: getISTDateTimeParts().dateStr,
      index,
      expiryDate: session.expiryDate,
      accountSlot: 0,
      dayStatus: 'NO_TRADE',
      tradesCount: 0,
      winCount: 0,
      lossCount: 0,
      netPnl: 0,
      note: 'No qualifying CE/PE signal by 15:05 IST deadline.',
    });
    await this.audit('INFO', 'ZeroHeroScheduler', `${index} marked NO TRADE at 15:05 IST deadline.`, {
      index,
      expiryDate: session.expiryDate,
    });
  }

  /**
   * Independent backend 15:15:00 IST compulsory time-exit safeguard.
   * Executes all connected accounts in parallel via Promise.allSettled
   * so one account's delay or failure never blocks the others.
   */
  async execute1515TimeExit(index: ZeroHeroIndex): Promise<void> {
    const config = await this.deps.repo.getConfig();
    const open = (await this.deps.repo.getOpenPositions()).filter(
      (p) => p.index === index && p.openQty > 0
    );
    await Promise.allSettled(
      open.map((pos) => {
        const refLtp = this.liveOptionLtp.get(pos.instrumentToken) ?? pos.avgEntryPrice;
        return this.exitSinglePosition(
          pos,
          'TIME_EXIT_15_15',
          config.executionMode,
          config.orderExecutionPolicy,
          refLtp
        );
      })
    );
  }

  /**
   * Emergency Stop: immediately disables new entries and exits all open Zero Hero positions
   * in parallel across all accounts via Promise.allSettled, tagged distinctly as EMERGENCY_EXIT.
   */
  async emergencyStopAll(): Promise<void> {
    const config = await this.deps.repo.updateConfig({ engineEnabled: false });
    await this.audit(
      'ERROR',
      'EmergencyControl',
      'EMERGENCY STOP triggered: new entries halted, initiating parallel audited square-off of all open Zero Hero positions.'
    );

    const open = (await this.deps.repo.getOpenPositions()).filter((p) => p.openQty > 0);
    await Promise.allSettled(
      open.map((pos) => {
        const refLtp = this.liveOptionLtp.get(pos.instrumentToken) ?? pos.avgEntryPrice;
        return this.exitSinglePosition(
          pos,
          'EMERGENCY_EXIT',
          config.executionMode,
          config.orderExecutionPolicy,
          refLtp
        );
      })
    );
  }

  private async recordDailySummary(session: ZeroHeroSessionRecord): Promise<void> {
    const allPos = (await this.deps.repo.getAllPositions()).filter(
      (p) => p.sessionId === session.id && p.status === 'CLOSED'
    );
    if (allPos.length === 0) return;

    const tradeDate = getISTDateTimeParts().dateStr;
    let combinedPnl = 0;
    let combinedWins = 0;
    let combinedLosses = 0;

    for (const p of allPos) {
      combinedPnl += p.realizedPnl;
      if (p.realizedPnl >= 0) combinedWins += 1;
      else combinedLosses += 1;

      await this.deps.repo.upsertDailyResult({
        tradeDate,
        index: session.index,
        expiryDate: session.expiryDate,
        accountSlot: p.accountSlot,
        dayStatus: p.realizedPnl >= 0 ? 'PROFIT' : 'LOSS',
        tradesCount: 1,
        winCount: p.realizedPnl >= 0 ? 1 : 0,
        lossCount: p.realizedPnl < 0 ? 1 : 0,
        netPnl: p.realizedPnl,
      });
    }

    await this.deps.repo.upsertDailyResult({
      tradeDate,
      index: session.index,
      expiryDate: session.expiryDate,
      accountSlot: 0,
      dayStatus: combinedPnl >= 0 ? 'PROFIT' : 'LOSS',
      tradesCount: allPos.length,
      winCount: combinedWins,
      lossCount: combinedLosses,
      netPnl: Number(combinedPnl.toFixed(4)),
    });
  }

  async closePositionById(positionId: number, accountSlot: AccountSlot): Promise<boolean> {
    const config = await this.deps.repo.getConfig();
    const open = await this.deps.repo.getOpenPositions();
    const pos = open.find((p) => p.id === positionId && p.accountSlot === accountSlot && p.openQty > 0);
    if (!pos) return false;
    const refLtp = this.liveOptionLtp.get(pos.instrumentToken) ?? pos.avgEntryPrice;
    await this.exitSinglePosition(
      pos,
      'MANUAL_EXIT',
      config.executionMode,
      config.orderExecutionPolicy,
      refLtp
    );
    return true;
  }

  async getOptionSubscriptionsToRestore(): Promise<
    Array<{
      index: ZeroHeroIndex;
      exchange: 'NFO' | 'BFO';
      token: string;
      contract: string;
      side: 'CE' | 'PE';
    }>
  > {
    const subs = new Map<
      string,
      { index: ZeroHeroIndex; exchange: 'NFO' | 'BFO'; token: string; contract: string; side: 'CE' | 'PE' }
    >();
    for (const [index, ref] of this.references.entries()) {
      const sess = this.sessions.get(index);
      if (!sess || TERMINAL_STATES.has(sess.state)) continue;
      const exch: 'NFO' | 'BFO' = index === 'SENSEX' ? 'BFO' : 'NFO';
      subs.set(`${exch}|${ref.ceToken}`, {
        index,
        exchange: exch,
        token: ref.ceToken,
        contract: ref.ceContract,
        side: 'CE',
      });
      subs.set(`${exch}|${ref.peToken}`, {
        index,
        exchange: exch,
        token: ref.peToken,
        contract: ref.peContract,
        side: 'PE',
      });
    }
    const openPos = await this.deps.repo.getOpenPositions();
    for (const pos of openPos) {
      if (pos.openQty <= 0) continue;
      const exch: 'NFO' | 'BFO' = pos.index === 'SENSEX' ? 'BFO' : 'NFO';
      subs.set(`${exch}|${pos.instrumentToken}`, {
        index: pos.index,
        exchange: exch,
        token: pos.instrumentToken,
        contract: pos.contract,
        side: pos.optionSide,
      });
    }
    return Array.from(subs.values());
  }

  getLiveStatusSnapshot() {
    const buildIndexView = (index: ZeroHeroIndex) => {
      const session = this.sessions.get(index) ?? null;
      const expiry = this.expiries.get(index) ?? null;
      const ref = this.references.get(index) ?? null;
      return {
        index,
        state: session?.state ?? ('WAITING_FOR_EXPIRY' as ZeroHeroState),
        expiryDate: session?.expiryDate ?? expiry?.expiryDate ?? null,
        eligibleToday: Boolean(session),
        winningSide: session?.winningSide ?? null,
        blockedReason: session?.blockedReason ?? null,
        ceContract: ref?.ceContract ?? null,
        ceStrike: ref?.ceStrike ?? null,
        ceReference: ref?.ceReferencePremium ?? null,
        ceTrigger: ref?.ceTriggerPrice ?? null,
        ceLtp: ref ? (this.liveOptionLtp.get(ref.ceToken) ?? null) : null,
        peContract: ref?.peContract ?? null,
        peStrike: ref?.peStrike ?? null,
        peReference: ref?.peReferencePremium ?? null,
        peTrigger: ref?.peTriggerPrice ?? null,
        peLtp: ref ? (this.liveOptionLtp.get(ref.peToken) ?? null) : null,
        lotSize: ref?.lotSize ?? expiry?.lotSize ?? null,
      };
    };

    return {
      bootReconciled: this.bootReconciled,
      NIFTY: buildIndexView('NIFTY'),
      SENSEX: buildIndexView('SENSEX'),
    };
  }
}
