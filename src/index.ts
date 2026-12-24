import http from 'node:http';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import { Pool } from 'pg';
import { createZeroHeroRouter } from './routes/zeroHeroRoutes.js';
import { computeAccountOrderSize } from './services/strategies/zeroHero/accountExecutionDispatcher.js';
import { ExpiryResolver } from './services/strategies/zeroHero/expiryResolver.js';
import { ZeroHeroEngine } from './services/strategies/zeroHero/zeroHeroEngine.js';
import {
  InMemoryZeroHeroRepository,
  PgZeroHeroRepository,
  type IZeroHeroRepository,
} from './services/strategies/zeroHero/zeroHeroRepository.js';
import { ZeroHeroScheduler } from './services/strategies/zeroHero/zeroHeroScheduler.js';
import {
  getISTDateTimeParts,
  type AccountSlot,
} from './services/strategies/zeroHero/zeroHeroTypes.js';
import { WsHub } from './services/ws/wsHub.js';
import { CryptoVault } from './services/security/cryptoVault.js';
import { ZebuAutoLoginScheduler } from './services/zebu/zebuAutoLoginScheduler.js';
import { ZebuBrokerManager } from './services/zebu/zebuClient.js';
import {
  InMemoryZebuCredentialsRepository,
  PgZebuCredentialsRepository,
} from './services/zebu/zebuCredentialsRepository.js';
import { ZebuMarketDataFeed } from './services/zebu/zebuMarketData.js';

dotenv.config();

const PORT = Number(process.env.PORT || 4000);
const API_KEY = (process.env.API_KEY || '').trim();
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5173';
const ALLOWED_ORIGINS = CORS_ORIGIN.split(',')
  .map((o) => o.trim())
  .filter(Boolean);

export function createAppServer(options?: { repo?: IZeroHeroRepository }) {
  const app = express();
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
          cb(null, true);
          return;
        }
        cb(null, true);
      },
      credentials: true,
    })
  );
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'zero-hero-backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
  });

  // Optional API Key authentication
  app.use('/api', (req, res, next) => {
    if (req.path === '/zebu/oauth/callback') {
      next();
      return;
    }
    if (API_KEY && req.header('x-api-key') !== API_KEY) {
      res.status(401).json({ error: 'Unauthorized: invalid x-api-key' });
      return;
    }
    next();
  });

  const wsHub = new WsHub();
  const pool = process.env.DATABASE_URL
    ? new Pool({ connectionString: process.env.DATABASE_URL })
    : null;
  const repo: IZeroHeroRepository =
    options?.repo ?? (pool ? new PgZeroHeroRepository(pool) : new InMemoryZeroHeroRepository());
  const credsRepo = pool
    ? new PgZebuCredentialsRepository(pool)
    : new InMemoryZebuCredentialsRepository();
  const vault = process.env.CREDENTIAL_ENCRYPTION_KEY
    ? new CryptoVault(process.env.CREDENTIAL_ENCRYPTION_KEY)
    : undefined;
  const broker = new ZebuBrokerManager({ vault, credsRepo });

  const expiryResolver = new ExpiryResolver(broker);
  const engine = new ZeroHeroEngine({
    repo,
    expiryResolver,
    broker,
    onBroadcast: (event) => wsHub.broadcast(event),
  });

  const liveOptionLtpMap = new Map<string, number>();

  const marketFeed = new ZebuMarketDataFeed({
    onSpotTick: (spot) => {
      const both = marketFeed.getSpotTelemetry();
      wsHub.broadcast({
        type: 'MARKET_TICK',
        payload: {
          ...both.NIFTY,
          nifty: both.NIFTY,
          sensex: both.SENSEX,
          updatedIndex: spot.index,
        },
      });
    },
    onSpotCandle: (index, candle) => {
      wsHub.broadcast({
        type: 'CANDLE_UPDATE',
        payload: { ...candle, index },
      });
    },
    onOptionTick: (meta, ltp, nowIso) => {
      liveOptionLtpMap.set(meta.token, ltp);
      // Autonomous server-side risk evaluation (SL / 2x Breakeven / 3x Target) — runs with browser closed!
      void engine.onOptionTick(meta.token, ltp, nowIso);
      // Broadcast live option LTP & unrealized MTM to any connected dashboard
      void repo.getOpenPositions().then((openPos) => {
        if (openPos.length === 0) return;
        const enriched = openPos.map((p) => {
          const curLtp = liveOptionLtpMap.get(p.instrumentToken) ?? p.avgEntryPrice;
          const unrealizedPnl = Number(((curLtp - p.avgEntryPrice) * p.openQty).toFixed(2));
          return {
            id: String(p.id),
            accountSlot: p.accountSlot,
            contract: p.contract,
            strike: String(p.strike),
            side: 'BUY' as const,
            lots: 1,
            qty: p.openQty,
            avgEntry: p.avgEntryPrice,
            liveLtp: curLtp,
            unrealizedPnl,
            activeRiskLabel: p.costStopActivated ? 'COST STOP ACTIVE' : 'INITIAL SL (50%)',
            activeSlDisplay: `SL ₹${p.activeSlPrice} | TGT ₹${p.targetPrice}`,
          };
        });
        const totalMtm = enriched.reduce((s, p) => s + p.unrealizedPnl, 0);
        wsHub.broadcast({ type: 'POSITIONS_UPDATE', payload: enriched });
        wsHub.broadcast({ type: 'PNL_UPDATE', payload: { unrealizedMtmPnl: totalMtm } });
      });
    },
    onOptionCandleComplete: (candle) => {
      // Autonomous server-side 1m option candle entry evaluation — runs with browser closed!
      void engine.onCompletedOptionCandle(candle, Date.now());
      wsHub.broadcast({ type: 'CANDLE_UPDATE', payload: candle });
    },
    onFeedStatusChange: (connected, reason) => {
      void repo.appendAuditLog({
        index: null,
        expiryDate: null,
        accountSlot: null,
        severity: connected ? 'SUCCESS' : 'WARN',
        source: 'ZebuMarketDataFeed',
        message: reason,
        payload: { connected },
      });
    },
  });

  const syncBrokerMasterAndExpiries = async () => {
    const records = await broker.syncLiveInstrumentMaster();
    if (records.length > 0) {
      const todayIST = getISTDateTimeParts().dateStr;
      await engine.evaluateExpiryForDate('NIFTY', todayIST);
      await engine.evaluateExpiryForDate('SENSEX', todayIST);
    }
    return broker.getLiveLotSizes();
  };

  const ensureMarketFeedConnected = (syncExpiries = true) => {
    const creds = broker.getPrimaryActiveCredentials();
    if (creds && !marketFeed.isConnected()) {
      marketFeed.connectWithSession(creds);
    }
    if (syncExpiries) {
      void syncBrokerMasterAndExpiries();
    }
  };

  const autoLoginScheduler = new ZebuAutoLoginScheduler({
    getSlotsWithSavedCredentials: () => broker.getSlotsWithSavedCredentials(),
    autoLoginSlot: async (slot, now) => {
      const res = await broker.autoLoginFromSavedCredentials(slot, now);
      if (res.ok) {
        ensureMarketFeedConnected();
        wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts: broker.getAllPublicStatuses() } });
      }
      return { ok: res.ok, error: res.error };
    },
    refreshMarginsForConnected: async () => {
      const accounts = await broker.refreshMargin();
      wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    },
    onAudit: async (severity, message, slot) => {
      await repo.appendAuditLog({
        index: null,
        expiryDate: null,
        accountSlot: slot ?? null,
        severity,
        source: 'ZebuAutoLoginScheduler',
        message,
        payload: {},
      });
    },
  });

  const scheduler = new ZeroHeroScheduler({
    on1430Observation: async (index, now) => {
      const liveSnap = engine.getLiveStatusSnapshot();
      if (!liveSnap[index].eligibleToday) {
        return;
      }
      const spots = marketFeed.getSpotTelemetry();
      const spotPrice = spots[index].ltp;
      const expiryDate = liveSnap[index].expiryDate;
      await repo.appendAuditLog({
        index,
        expiryDate,
        accountSlot: null,
        severity: 'INFO',
        source: 'ZeroHeroScheduler',
        message: `14:30 IST autonomous observation triggered for ${index} (spot ₹${spotPrice}).`,
        payload: { spotPrice },
      });
      if (expiryDate && spotPrice > 0) {
        const chainQuotes = await broker.fetchOptionChainQuotes({ index, expiryDate, spotPrice });
        const captured = await engine.capture1430References({
          index,
          underlyingSpot: spotPrice,
          chainQuotes,
          observedAt: now,
        });
        if (captured.ok && captured.record) {
          const exch: 'NFO' | 'BFO' = index === 'SENSEX' ? 'BFO' : 'NFO';
          marketFeed.subscribeOption({
            index,
            exchange: exch,
            token: captured.record.ceToken,
            contract: captured.record.ceContract,
            side: 'CE',
          });
          marketFeed.subscribeOption({
            index,
            exchange: exch,
            token: captured.record.peToken,
            contract: captured.record.peContract,
            side: 'PE',
          });
        }
      }
    },
    on1505EntryDeadline: async (index) => {
      await engine.markNoTradeAtDeadline(index);
    },
    on1515TimeExit: async (index) => {
      await engine.execute1515TimeExit(index);
    },
  });

  // ---- Zero Hero Routes ----
  app.use('/api/zero-hero', createZeroHeroRouter({ engine, repo }));

  // ---- Zebu MYNT 4-Account Routes ----
  app.get('/api/zebu/oauth/callback', (req, res) => {
    const code = String(req.query.code || '');
    const state = String(req.query.state || 'slot_1');
    const slotMatch = state.match(/(\d)/);
    const slot = slotMatch ? slotMatch[1] : '1';
    const redirectUrl = `${CORS_ORIGIN.replace(/\/+$/, '')}/?zebu_code=${encodeURIComponent(
      code
    )}&zebu_slot=${encodeURIComponent(slot)}`;
    res.redirect(302, redirectUrl);
  });

  app.get('/api/zebu/status', (_req, res) => {
    res.json({ accounts: broker.getAllPublicStatuses() });
  });

  app.post('/api/zebu/refresh-margin', async (req, res) => {
    const slot = req.body?.accountSlot as AccountSlot | undefined;
    const accounts = await broker.refreshMargin(slot);
    wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    res.json({ accounts, message: 'Margins refreshed.' });
  });

  app.post('/api/zebu/toggle', async (req, res) => {
    const slot = Number(req.body?.accountSlot) as AccountSlot;
    const enabled = Boolean(req.body?.executionEnabled);
    const account = broker.toggleExecution(slot, enabled);
    if (pool) {
      await pool.query(
        `INSERT INTO zebu_account_preferences (account_slot, execution_enabled, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (account_slot) DO UPDATE
         SET execution_enabled = EXCLUDED.execution_enabled, updated_at = NOW()`,
        [slot, enabled]
      );
    }
    const accounts = broker.getAllPublicStatuses();
    wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    res.json({ account, accounts });
  });

  app.post('/api/zebu/oauth/connect', async (req, res) => {
    try {
      const account = await broker.connectOAuth(req.body);
      ensureMarketFeedConnected();
      const accounts = broker.getAllPublicStatuses();
      wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
      res.json({ account, accounts, message: `Account ${account.accountSlot} connected via OAuth 2.0.` });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'OAuth connection failed.' });
    }
  });

  app.post('/api/zebu/connect', async (req, res) => {
    try {
      const account = await broker.connectLegacy(req.body);
      ensureMarketFeedConnected();
      const accounts = broker.getAllPublicStatuses();
      wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
      res.json({ account, accounts, message: `Account ${account.accountSlot} connected via QuickAuth.` });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'QuickAuth failed.' });
    }
  });

  app.post('/api/zebu/disconnect', async (req, res) => {
    const slot = Number(req.body?.accountSlot) as AccountSlot;
    const account = await broker.disconnect(slot);
    const accounts = broker.getAllPublicStatuses();
    wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    res.json({ account, accounts, message: `Account ${slot} disconnected (saved credentials preserved).` });
  });

  app.delete('/api/zebu/credentials/:slot', async (req, res) => {
    const slot = Number(req.params.slot) as AccountSlot;
    const account = await broker.deleteSavedCredentials(slot);
    const accounts = broker.getAllPublicStatuses();
    wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    res.json({ account, accounts, message: `Account ${slot} saved credentials deleted.` });
  });

  app.post('/api/zebu/auto-login', async (req, res) => {
    const slot = Number(req.body?.accountSlot) as AccountSlot;
    const result = await broker.autoLoginFromSavedCredentials(slot);
    if (!result.ok) {
      res.status(400).json({ error: result.error || 'Auto-login failed.' });
      return;
    }
    ensureMarketFeedConnected();
    const accounts = broker.getAllPublicStatuses();
    wsHub.broadcast({ type: 'ZEBU_STATUS', payload: { accounts } });
    res.json({ account: result.status, accounts, message: `Account ${slot} auto-login succeeded.` });
  });

  const buildCapitalPreviewRows = async (
    cap: import('./services/strategies/zeroHero/zeroHeroTypes.js').CapitalSizingConfig,
    optionPremium = 35,
    officialLotSize?: number
  ) => {
    const liveLots = broker.getLiveLotSizes();
    const effectiveLotSize = officialLotSize ?? liveLots.niftyLotSize ?? liveLots.sensexLotSize ?? 65;
    const snaps = await broker.getAccountSnapshots();
    return snaps.map((a) => {
      // In preview mode, calculate allocation for any connected account so user can preview before enabling
      const sizing = computeAccountOrderSize({
        account: { ...a, executionEnabled: a.connected ? true : a.executionEnabled },
        capitalConfig: cap,
        optionPremium,
        officialLotSize: effectiveLotSize,
      });
      return {
        accountSlot: a.accountSlot,
        connected: a.connected,
        availableMargin: a.availableMargin,
        allocatedCapital: sizing.allocatedCapital,
        computedLots: sizing.affordableLots,
        computedQty: sizing.orderQuantity,
      };
    });
  };

  // ---- Capital & Execution Settings Routes ----
  app.get('/api/capital/config', async (_req, res) => {
    const cap = await repo.getCapitalConfig();
    const previewRows = await buildCapitalPreviewRows(cap, 35);
    res.json({ ...cap, previewRows });
  });

  const normalizeSizingMode = (raw: unknown): 'COMPOUNDING_PCT' | 'FIXED_CAPITAL_PCT' | 'FIXED_LOTS' => {
    if (raw === 'FIXED_LOTS') return 'FIXED_LOTS';
    if (raw === 'FIXED_CAPITAL_PCT') return 'FIXED_CAPITAL_PCT';
    // Accept both 'CAPITAL_PCT' (frontend) and 'COMPOUNDING_PCT' (DB)
    return 'COMPOUNDING_PCT';
  };

  app.put('/api/capital/config', async (req, res) => {
    try {
      const body = req.body ?? {};
      const patch = {
        ...body,
        ...(body.sizingMode !== undefined ? { sizingMode: normalizeSizingMode(body.sizingMode) } : {}),
      };
      const updated = await repo.updateCapitalConfig(patch);
      const previewRows = await buildCapitalPreviewRows(updated, 35);
      res.json({ ...updated, previewRows });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save capital config.' });
    }
  });

  app.post('/api/capital/preview', async (req, res) => {
    try {
      const cur = await repo.getCapitalConfig();
      const body = req.body ?? {};
      const draft = {
        ...cur,
        ...body,
        ...(body.sizingMode !== undefined ? { sizingMode: normalizeSizingMode(body.sizingMode) } : {}),
      };
      const previewRows = await buildCapitalPreviewRows(
        draft,
        Number(body.referencePremium || 35),
        body.lotSize ? Number(body.lotSize) : undefined
      );
      res.json({ previewRows });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to preview capital sizing.' });
    }
  });

  app.post('/api/zero-hero/sync-instruments', async (_req, res) => {
    const lotInfo = await syncBrokerMasterAndExpiries();
    res.json({ ...lotInfo, message: 'Instrument master synced from Zebu MYNT.' });
  });

  app.get('/api/settings/execution', async (_req, res) => {
    const cfg = await repo.getConfig();
    let lotInfo = broker.getLiveLotSizes();
    if (!lotInfo.niftyLotSize || !lotInfo.sensexLotSize) {
      lotInfo = await syncBrokerMasterAndExpiries();
    }
    res.json({
      tradingMode: cfg.executionMode === 'LIVE_AUTO' ? 'LIVE_AUTO' : 'LIVE_MANUAL',
      lotSize: lotInfo.niftyLotSize ?? 65,
      niftyLotSize: lotInfo.niftyLotSize,
      sensexLotSize: lotInfo.sensexLotSize,
      niftyNextExpiry: lotInfo.niftyNextExpiry,
      sensexNextExpiry: lotInfo.sensexNextExpiry,
      lotSizeSource: lotInfo.source,
      lotSizeConfirmed: true,
      orderPolicy: cfg.orderExecutionPolicy,
    });
  });

  app.put('/api/settings/execution', async (req, res) => {
    const mode = req.body?.tradingMode === 'LIVE_AUTO' ? 'LIVE_AUTO' : 'LIVE_MANUAL';
    const policy = req.body?.orderPolicy || 'MARKET';
    await repo.updateConfig({
      executionMode: mode,
      orderExecutionPolicy: policy,
    });
    const lotInfo = broker.getLiveLotSizes();
    res.json({
      tradingMode: mode,
      lotSize: lotInfo.niftyLotSize ?? Number(req.body?.lotSize || 65),
      niftyLotSize: lotInfo.niftyLotSize,
      sensexLotSize: lotInfo.sensexLotSize,
      niftyNextExpiry: lotInfo.niftyNextExpiry,
      sensexNextExpiry: lotInfo.sensexNextExpiry,
      lotSizeSource: lotInfo.source,
      lotSizeConfirmed: Boolean(req.body?.lotSizeConfirmed),
      orderPolicy: policy,
    });
  });

  // ---- Shared Terminal Snapshot, Calendar, Trades, Orders ----
  app.get('/api/dashboard/snapshot', async (_req, res) => {
    const cfg = await repo.getConfig();
    const openPositions = await repo.getOpenPositions();
    const audit = await repo.getAuditLogs(60);
    const live = engine.getLiveStatusSnapshot();
    const allPositions = await repo.getAllPositions();
    const realizedDailyPnl = allPositions
      .filter((p) => p.status === 'CLOSED')
      .reduce((sum, p) => sum + p.realizedPnl, 0);

    const spots = marketFeed.getSpotTelemetry();
    const mappedPositions = openPositions.map((p) => {
      const liveLtp = liveOptionLtpMap.get(p.instrumentToken) ?? p.avgEntryPrice;
      const unrealizedPnl = Number(((liveLtp - p.avgEntryPrice) * p.openQty).toFixed(2));
      return {
        id: String(p.id),
        accountSlot: p.accountSlot,
        contract: p.contract,
        strike: String(p.strike),
        side: 'BUY' as const,
        lots: 1,
        qty: p.openQty,
        avgEntry: p.avgEntryPrice,
        liveLtp,
        unrealizedPnl,
        activeRiskLabel: p.costStopActivated ? 'COST STOP ACTIVE' : 'INITIAL SL (50%)',
        activeSlDisplay: `SL ₹${p.activeSlPrice} | TGT ₹${p.targetPrice}`,
      };
    });
    const unrealizedMtmPnl = mappedPositions.reduce((sum, p) => sum + p.unrealizedPnl, 0);

    res.json({
      market: {
        ...spots.NIFTY,
        nifty: spots.NIFTY,
        sensex: spots.SENSEX,
      },
      strategy: {
        statusLabel: `${live.NIFTY.state} | ${live.SENSEX.state}`,
        entriesEnabled: cfg.engineEnabled,
        tradingMode: cfg.executionMode === 'LIVE_AUTO' ? 'LIVE_AUTO' : 'LIVE_MANUAL',
        realizedDailyPnl,
        unrealizedMtmPnl,
        referenceMetrics: [
          {
            id: 'nifty-status',
            label: 'NIFTY Zero Hero',
            value: live.NIFTY.state,
            sublabel: live.NIFTY.expiryDate ? `Expiry ${live.NIFTY.expiryDate}` : 'Checking expiry',
            tone: live.NIFTY.state === 'POSITION_OPEN' || live.NIFTY.state === 'COST_STOP_ACTIVE' ? 'emerald' : 'neutral',
          },
          {
            id: 'sensex-status',
            label: 'SENSEX Zero Hero',
            value: live.SENSEX.state,
            sublabel: live.SENSEX.expiryDate ? `Expiry ${live.SENSEX.expiryDate}` : 'Checking expiry',
            tone: live.SENSEX.state === 'POSITION_OPEN' || live.SENSEX.state === 'COST_STOP_ACTIVE' ? 'emerald' : 'neutral',
          },
          {
            id: 'zh-mode',
            label: 'Execution Mode',
            value: cfg.executionMode,
            sublabel: cfg.engineEnabled ? 'Entries Enabled' : 'Stopped (Safe Default)',
            tone: cfg.executionMode === 'LIVE_AUTO' ? 'emerald' : 'amber',
          },
          {
            id: 'zh-reconcile',
            label: 'Boot Reconciliation',
            value: live.bootReconciled ? 'VERIFIED' : 'REQUIRED',
            sublabel: '4-Account Broker Sync',
            tone: live.bootReconciled ? 'emerald' : 'amber',
          },
        ],
        pendingManualSignal: null,
      },
      positions: mappedPositions,
      candles: marketFeed.getSpotCandles('NIFTY'),
      priceLines: [],
      markers: [],
      logs: audit.map((a) => ({
        id: a.eventId,
        timestamp: a.createdAt.slice(11, 19),
        severity: a.severity,
        source: a.source,
        message: a.message,
        accountSlot: a.accountSlot ?? undefined,
      })),
      zebuAccounts: broker.getAllPublicStatuses(),
      zeroHero: { config: cfg, live },
    });
  });

  app.get('/api/calendar', async (req, res) => {
    const now = new Date();
    const year = Number(req.query.year || now.getFullYear());
    const month = Number(req.query.month || now.getMonth() + 1);
    const rows = await repo.getDailyResults(year, month);
    const combined = rows.filter((r) => r.accountSlot === 0);

    const byDate = new Map<string, typeof combined>();
    for (const r of combined) {
      const list = byDate.get(r.tradeDate) ?? [];
      list.push(r);
      byDate.set(r.tradeDate, list);
    }

    const days = Array.from(byDate.entries()).map(([date, list]) => {
      const netPnl = list.reduce((s, x) => s + x.netPnl, 0);
      const tradesCount = list.reduce((s, x) => s + x.tradesCount, 0);
      const winCount = list.reduce((s, x) => s + x.winCount, 0);
      const lossCount = list.reduce((s, x) => s + x.lossCount, 0);
      const status =
        list.some((x) => x.dayStatus === 'BLOCKED')
          ? 'BLOCKED'
          : tradesCount === 0
            ? 'NO_TRADE'
            : netPnl >= 0
              ? 'PROFIT'
              : 'LOSS';
      return {
        date,
        status,
        netPnl: Number(netPnl.toFixed(2)),
        tradesCount,
        winCount,
        lossCount,
        note: list.map((x) => `${x.index}: ${x.dayStatus} (₹${x.netPnl.toFixed(2)})`).join(' | '),
      };
    });

    res.json({
      year,
      month,
      summary: {
        combinedNetPnl: Number(days.reduce((s, d) => s + d.netPnl, 0).toFixed(2)),
        totalTradingDays: days.filter((d) => d.tradesCount > 0).length,
        profitableDays: days.filter((d) => d.status === 'PROFIT').length,
        losingDays: days.filter((d) => d.status === 'LOSS').length,
        blockedDays: days.filter((d) => d.status === 'BLOCKED').length,
        noTradeDays: days.filter((d) => d.status === 'NO_TRADE').length,
      },
      days,
    });
  });

  app.get('/api/trades', async (req, res) => {
    const slotQ = Number(req.query.accountSlot);
    const all = await repo.getAllPositions();
    const closed = all.filter(
      (p) => p.status === 'CLOSED' && (!(slotQ >= 1 && slotQ <= 4) || p.accountSlot === slotQ)
    );
    res.json({
      trades: closed.map((p) => ({
        id: String(p.id),
        date: p.expiryDate,
        accountSlot: p.accountSlot,
        mode: 'LIVE_MANUAL',
        contract: p.contract,
        qty: p.filledQty,
        entryPrice: p.avgEntryPrice,
        exitPrice: p.exitPrice ?? p.avgEntryPrice,
        exitReason: p.exitReason ?? 'CLOSED',
        realizedPnl: p.realizedPnl,
      })),
    });
  });

  app.get('/api/orders', async (req, res) => {
    const slotNum = Number(req.query.accountSlot);
    const accountSlot =
      slotNum >= 1 && slotNum <= 4 ? (slotNum as AccountSlot) : undefined;
    const date = typeof req.query.date === 'string' && req.query.date ? req.query.date : undefined;
    const execs = await repo.getExecutions({ accountSlot, date });
    res.json({
      orders: execs.map((e) => ({
        id: String(e.id),
        time: e.createdAt.slice(11, 19),
        date: e.createdAt.slice(0, 10),
        accountSlot: e.accountSlot,
        mode: e.executionMode === 'LIVE_AUTO' ? 'LIVE_AUTO' : 'LIVE_MANUAL',
        symbol: e.contract,
        side: e.side,
        purpose: e.purpose,
        filledQty: e.filledQty,
        requestedQty: e.requestedQty,
        avgFillPrice: e.avgFillPrice,
        status: e.orderStatus,
        rejectionReason: e.rejectionReason,
        brokerOrderId: e.brokerOrderId ?? '—',
      })),
    });
  });

  // Existing control aliases delegating to Zero Hero engine
  app.post('/api/strategy/start', async (_req, res) => {
    await repo.updateConfig({ engineEnabled: true });
    res.json({ message: 'Strategy entries enabled.' });
  });
  app.post('/api/strategy/stop', async (_req, res) => {
    await repo.updateConfig({ engineEnabled: false });
    res.json({ message: 'Strategy new entries disabled.' });
  });
  app.post('/api/reconcile', async (_req, res) => {
    const report = await engine.reconcileNow();
    res.json({ message: report.ok ? 'Broker reconciled.' : 'Discrepancies found.', report });
  });
  app.post('/api/positions/close', async (req, res) => {
    const positionId = Number(req.body?.positionId);
    const accountSlot = Number(req.body?.accountSlot) as AccountSlot;
    if (!Number.isFinite(positionId) || !(accountSlot >= 1 && accountSlot <= 4)) {
      res.status(400).json({ error: 'Invalid positionId or accountSlot.' });
      return;
    }
    const closed = await engine.closePositionById(positionId, accountSlot);
    if (!closed) {
      res.status(404).json({ error: 'Open position not found.' });
      return;
    }
    res.json({ message: `Exit dispatched for position ${positionId} (Acc ${accountSlot}).` });
  });

  app.post('/api/emergency-stop', async (_req, res) => {
    await engine.emergencyStopAll();
    res.json({ message: 'Emergency stop executed.' });
  });

  const server = http.createServer(app);
  wsHub.attach(server);

  const restoreExecutionPreferences = async () => {
    if (!pool) return;
    try {
      const { rows } = await pool.query(
        'SELECT account_slot, execution_enabled FROM zebu_account_preferences'
      );
      for (const r of rows) {
        const slot = Number(r.account_slot) as AccountSlot;
        if (slot >= 1 && slot <= 4) {
          broker.toggleExecution(slot, Boolean(r.execution_enabled));
        }
      }
    } catch {
      // ignore if table not ready
    }
  };

  return {
    app,
    server,
    engine,
    repo,
    broker,
    marketFeed,
    scheduler,
    autoLoginScheduler,
    syncBrokerMasterAndExpiries,
    ensureMarketFeedConnected,
    restoreExecutionPreferences,
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));
if (isMain || process.env.START_SERVER === 'true') {
  const {
    server,
    engine,
    broker,
    marketFeed,
    scheduler,
    autoLoginScheduler,
    syncBrokerMasterAndExpiries,
    ensureMarketFeedConnected,
    restoreExecutionPreferences,
  } = createAppServer();
  void (async () => {
    await restoreExecutionPreferences();
    const restored = await broker.restoreUnexpiredSessionsOnBoot();
    if (restored.length > 0) {
      ensureMarketFeedConnected(false);
      await syncBrokerMasterAndExpiries();
    }
    await engine.initializeAndRecover();
    const subsToRestore = await engine.getOptionSubscriptionsToRestore();
    for (const sub of subsToRestore) {
      marketFeed.subscribeOption(sub);
    }
    scheduler.start(1000);
    autoLoginScheduler.start(15_000);
    server.listen(PORT, () => {
      console.log(
        `Zero Hero Trading Backend listening on http://localhost:${PORT} (restored sessions: ${restored.length})`
      );
    });
  })();
}
