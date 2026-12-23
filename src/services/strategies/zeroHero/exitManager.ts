import { PositionManager } from './positionManager.js';
import type {
  AccountExecutionRecord,
  ExecutionMode,
  ExecutionPurpose,
  ExitReason,
  IBrokerExecutionAdapter,
  OrderExecutionPolicy,
  ZeroHeroPositionRecord,
} from './zeroHeroTypes.js';

function exitReasonToPurpose(reason: ExitReason): ExecutionPurpose {
  switch (reason) {
    case 'SL':
      return 'SL_EXIT';
    case 'COST_STOP_BE':
      return 'COST_STOP_EXIT';
    case 'TARGET':
      return 'TARGET_EXIT';
    case 'TIME_EXIT_15_15':
      return 'TIME_EXIT';
    case 'EMERGENCY_EXIT':
      return 'EMERGENCY_EXIT';
    case 'MANUAL_EXIT':
      return 'MANUAL_EXIT';
  }
}

export interface ExitDispatchResult {
  position: ZeroHeroPositionRecord;
  execution: Omit<AccountExecutionRecord, 'id'> | null;
  duplicatePrevented: boolean;
  needsEscalation: boolean;
  escalationReason?: string;
}

/**
 * Manages safe, idempotent exits per account:
 * - Protects against duplicate exit orders for the same open position.
 * - Never sends an exit quantity greater than confirmed openQty.
 * - Handles partial exit fills and rejected exits with escalation.
 */
export class ExitManager {
  private readonly inflightExitPositions = new Set<number>();
  private readonly positionManager = new PositionManager();

  async executeExitForPosition(params: {
    position: ZeroHeroPositionRecord;
    exchange: 'NFO' | 'BFO';
    exitReason: ExitReason;
    executionMode: ExecutionMode;
    policy: OrderExecutionPolicy;
    broker: IBrokerExecutionAdapter;
    referencePrice?: number;
    chargesEstimator?: (qty: number, price: number) => number;
  }): Promise<ExitDispatchResult> {
    const {
      position,
      exchange,
      exitReason,
      executionMode,
      policy,
      broker,
      referencePrice,
      chargesEstimator,
    } = params;

    if (position.openQty <= 0 || position.status === 'CLOSED') {
      return {
        position,
        execution: null,
        duplicatePrevented: true,
        needsEscalation: false,
      };
    }

    if (this.inflightExitPositions.has(position.id)) {
      return {
        position,
        execution: null,
        duplicatePrevented: true,
        needsEscalation: false,
      };
    }

    this.inflightExitPositions.add(position.id);
    const nowIso = new Date().toISOString();
    const purpose = exitReasonToPurpose(exitReason);
    const qtyToExit = position.openQty;
    const intentId = `ZH-EXIT:${position.index}:${position.expiryDate}:ACC${position.accountSlot}:P${position.id}:${purpose}:${qtyToExit}`;

    try {
      const response = await broker.placeOrder({
        accountSlot: position.accountSlot,
        clientIntentId: intentId,
        exchange,
        contract: position.contract,
        token: position.instrumentToken,
        side: 'SELL',
        quantity: qtyToExit,
        policy,
        referencePrice,
      });

      const execution: Omit<AccountExecutionRecord, 'id'> = {
        sessionId: position.sessionId,
        signalId: position.signalId,
        positionId: position.id,
        accountSlot: position.accountSlot,
        index: position.index,
        executionMode,
        intentId,
        purpose,
        side: 'SELL',
        contract: position.contract,
        requestedQty: qtyToExit,
        filledQty: response.filledQty,
        avgFillPrice: response.avgFillPrice,
        brokerOrderId: response.brokerOrderId,
        orderStatus: response.status,
        rejectionReason: response.rejectionReason,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      if (!response.accepted || response.status === 'REJECTED') {
        return {
          position: { ...position, status: 'RECONCILIATION_REQUIRED', updatedAt: nowIso },
          execution,
          duplicatePrevented: false,
          needsEscalation: true,
          escalationReason:
            response.rejectionReason ||
            `Exit order (${exitReason}) rejected for Account ${position.accountSlot}.`,
        };
      }

      if (response.filledQty > 0 && response.avgFillPrice !== null) {
        const charges = chargesEstimator
          ? chargesEstimator(response.filledQty, response.avgFillPrice)
          : 0;
        const updatedPos = this.positionManager.applyExitFill(
          position,
          response.filledQty,
          response.avgFillPrice,
          exitReason,
          charges,
          nowIso
        );
        const partial = updatedPos.openQty > 0;
        return {
          position: updatedPos,
          execution,
          duplicatePrevented: false,
          needsEscalation: partial,
          escalationReason: partial
            ? `Partial exit fill (${response.filledQty}/${qtyToExit}) for Account ${position.accountSlot}; remaining ${updatedPos.openQty} qty requires continued exit management.`
            : undefined,
        };
      }

      // Accepted but still pending fill at broker
      return {
        position: { ...position, status: 'EXIT_PENDING', updatedAt: nowIso },
        execution,
        duplicatePrevented: false,
        needsEscalation: true,
        escalationReason: `Exit order (${response.brokerOrderId ?? intentId}) accepted but unfilled for Account ${position.accountSlot}.`,
      };
    } catch (err) {
      return {
        position: { ...position, status: 'RECONCILIATION_REQUIRED', updatedAt: nowIso },
        execution: {
          sessionId: position.sessionId,
          signalId: position.signalId,
          positionId: position.id,
          accountSlot: position.accountSlot,
          index: position.index,
          executionMode,
          intentId,
          purpose,
          side: 'SELL',
          contract: position.contract,
          requestedQty: qtyToExit,
          filledQty: 0,
          avgFillPrice: null,
          brokerOrderId: null,
          orderStatus: 'REJECTED',
          rejectionReason: err instanceof Error ? err.message : 'Broker exit call failed',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        duplicatePrevented: false,
        needsEscalation: true,
        escalationReason:
          err instanceof Error ? err.message : `Broker error during exit for Account ${position.accountSlot}`,
      };
    } finally {
      this.inflightExitPositions.delete(position.id);
    }
  }
}
