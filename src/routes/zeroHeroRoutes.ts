import { Router } from 'express';
import { z } from 'zod';
import type { ZeroHeroEngine } from '../services/strategies/zeroHero/zeroHeroEngine.js';
import type { IZeroHeroRepository } from '../services/strategies/zeroHero/zeroHeroRepository.js';
import type { AccountSlot, ZeroHeroIndex } from '../services/strategies/zeroHero/zeroHeroTypes.js';

const updateConfigSchema = z.object({
  executionMode: z.enum(['PAPER', 'LIVE_MANUAL', 'LIVE_AUTO']).optional(),
  orderExecutionPolicy: z.enum(['MARKET', 'LIMIT_IOC', 'LIMIT_BUFFER']).optional(),
  maxQuoteStalenessMs: z.number().int().min(500).max(30000).optional(),
  requireReconciledOnBoot: z.boolean().optional(),
  participatingAccounts: z
    .array(z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]))
    .min(1)
    .max(4)
    .optional(),
});

export function createZeroHeroRouter(deps: {
  engine: ZeroHeroEngine;
  repo: IZeroHeroRepository;
}): Router {
  const router = Router();
  const { engine, repo } = deps;

  router.get('/status', async (_req, res) => {
    const config = await repo.getConfig();
    res.json({
      config,
      live: engine.getLiveStatusSnapshot(),
    });
  });

  router.get('/config', async (_req, res) => {
    res.json(await repo.getConfig());
  });

  router.put('/config', async (req, res) => {
    const parsed = updateConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Zero Hero config payload', details: parsed.error.flatten() });
      return;
    }
    const updated = await repo.updateConfig(parsed.data);
    res.json(updated);
  });

  router.get('/expiry', async (_req, res) => {
    const expiries = await repo.getLatestExpiries();
    res.json({ expiries });
  });

  router.get('/references', async (req, res) => {
    const index = req.query.index as ZeroHeroIndex | undefined;
    const references = await repo.getReferencePrices(
      index === 'NIFTY' || index === 'SENSEX' ? index : undefined
    );
    res.json({ references });
  });

  router.get('/signals', async (req, res) => {
    const index = req.query.index as ZeroHeroIndex | undefined;
    const signals = await repo.getSignals(
      index === 'NIFTY' || index === 'SENSEX' ? index : undefined
    );
    res.json({ signals });
  });

  router.get('/positions', async (_req, res) => {
    const positions = await repo.getOpenPositions();
    res.json({ positions });
  });

  router.get('/trades', async (req, res) => {
    const all = await repo.getAllPositions();
    const closed = all.filter((p) => p.status === 'CLOSED');
    const slotQ = Number(req.query.accountSlot);
    const indexQ = req.query.index as string | undefined;
    const sideQ = req.query.side as string | undefined;
    const expiryQ = req.query.expiry as string | undefined;
    const reasonQ = req.query.exitReason as string | undefined;

    const filtered = closed.filter((p) => {
      if (slotQ >= 1 && slotQ <= 4 && p.accountSlot !== slotQ) return false;
      if ((indexQ === 'NIFTY' || indexQ === 'SENSEX') && p.index !== indexQ) return false;
      if ((sideQ === 'CE' || sideQ === 'PE') && p.optionSide !== sideQ) return false;
      if (expiryQ && p.expiryDate !== expiryQ) return false;
      if (reasonQ && p.exitReason !== reasonQ) return false;
      return true;
    });

    const refs = await repo.getReferencePrices();
    const signals = await repo.getSignals();
    const enriched = await Promise.all(
      filtered.map(async (p) => {
        const ref = refs.find((r) => r.sessionId === p.sessionId);
        const sig = signals.find((s) => s.id === p.signalId);
        const timeline = await repo.getPositionEvents(p.id);
        return {
          ...p,
          referencePremium:
            p.optionSide === 'CE' ? ref?.ceReferencePremium ?? null : ref?.peReferencePremium ?? null,
          triggerPremium:
            p.optionSide === 'CE' ? ref?.ceTriggerPrice ?? null : ref?.peTriggerPrice ?? null,
          signalCandleTime: sig?.signalCandleTime ?? null,
          signalCandleClose: sig?.signalCandleClose ?? null,
          timeline,
        };
      })
    );

    res.json({ trades: enriched });
  });

  router.get('/executions', async (req, res) => {
    const slotNum = Number(req.query.accountSlot);
    const accountSlot =
      slotNum === 1 || slotNum === 2 || slotNum === 3 || slotNum === 4
        ? (slotNum as AccountSlot)
        : undefined;
    const date = typeof req.query.date === 'string' && req.query.date ? req.query.date : undefined;
    const executions = await repo.getExecutions({ accountSlot, date });
    res.json({ executions });
  });

  router.get('/audit', async (req, res) => {
    const limit = Math.min(300, Math.max(10, Number(req.query.limit ?? 100)));
    const logs = await repo.getAuditLogs(limit);
    res.json({ logs });
  });

  router.post('/start', async (_req, res) => {
    const config = await repo.updateConfig({ engineEnabled: true });
    await repo.appendAuditLog({
      index: null,
      expiryDate: null,
      accountSlot: null,
      severity: 'SUCCESS',
      source: 'ZeroHeroAPI',
      message: `Zero Hero entries ENABLED (mode: ${config.executionMode}).`,
      payload: { executionMode: config.executionMode },
    });
    res.json({ message: 'Zero Hero entries enabled.', config });
  });

  router.post('/stop', async (_req, res) => {
    const config = await repo.updateConfig({ engineEnabled: false });
    await repo.appendAuditLog({
      index: null,
      expiryDate: null,
      accountSlot: null,
      severity: 'WARN',
      source: 'ZeroHeroAPI',
      message: 'Zero Hero new entries DISABLED.',
      payload: {},
    });
    res.json({ message: 'Zero Hero new entries disabled.', config });
  });

  router.post('/reconcile', async (_req, res) => {
    const report = await engine.reconcileNow();
    res.json({
      message: report.ok
        ? 'Reconciliation passed across all 4 accounts.'
        : 'Reconciliation completed with discrepancies.',
      report,
    });
  });

  router.post('/emergency-stop', async (_req, res) => {
    await engine.emergencyStopAll();
    res.json({ message: 'Emergency stop executed: new entries halted and open positions squared off.' });
  });

  return router;
}
