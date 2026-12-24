import WebSocket from 'ws';
import type { OptionCandle, OptionSide, ZeroHeroIndex } from '../strategies/zeroHero/zeroHeroTypes.js';

export interface SpotMarketTelemetry {
  index: ZeroHeroIndex;
  exchange: 'NSE' | 'BSE';
  token: string;
  symbol: string;
  ltp: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  change: number;
  changePct: number;
  timestamp: string;
  feedLive: boolean;
}

export interface OptionSubscriptionMeta {
  index: ZeroHeroIndex;
  exchange: 'NFO' | 'BFO';
  token: string;
  contract: string;
  side: OptionSide;
}

export interface ZebuMarketDataCallbacks {
  onSpotTick: (spot: SpotMarketTelemetry) => void;
  onSpotCandle: (index: ZeroHeroIndex, candle: { time: number; open: number; high: number; low: number; close: number }) => void;
  onOptionTick: (meta: OptionSubscriptionMeta, ltp: number, nowIso: string) => void;
  onOptionCandleComplete: (candle: OptionCandle) => void;
  onFeedStatusChange: (connected: boolean, reason: string) => void;
}

interface ActiveCandle {
  minuteSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Autonomous Server-Side Zebu MYNT NorenWSTP WebSocket Feed.
 * Runs 24/7 inside the Contabo Node.js backend — completely independent of any browser!
 * - Auto-reconnects on drop with backoff & heartbeat pings.
 * - Subscribes to NSE|26000 (NIFTY 50), BSE|1 (SENSEX), and active CE/PE option tokens.
 * - Builds real-time IST 1-minute OHLC candles and dispatches completed candles & live ticks
 *   directly into ZeroHeroEngine and WsHub.
 */
export class ZebuMarketDataFeed {
  private readonly wsUrl: string;
  private ws: WebSocket | null = null;
  private credentials: { uid: string; actid: string; susertoken: string } | null = null;
  private connected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private candleFlushTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  private readonly optionMetaByKey = new Map<string, OptionSubscriptionMeta>();
  private readonly spotCandles = new Map<ZeroHeroIndex, ActiveCandle>();
  private readonly spotHistory = new Map<ZeroHeroIndex, Array<{ time: number; open: number; high: number; low: number; close: number }>>([
    ['NIFTY', []],
    ['SENSEX', []],
  ]);
  private readonly optionCandles = new Map<string, ActiveCandle>();

  private readonly spots: Record<ZeroHeroIndex, SpotMarketTelemetry> = {
    NIFTY: {
      index: 'NIFTY',
      exchange: 'NSE',
      token: '26000',
      symbol: 'NIFTY 50',
      ltp: 0,
      open: 0,
      high: 0,
      low: 0,
      prevClose: 0,
      change: 0,
      changePct: 0,
      timestamp: '',
      feedLive: false,
    },
    SENSEX: {
      index: 'SENSEX',
      exchange: 'BSE',
      token: '1',
      symbol: 'SENSEX',
      ltp: 0,
      open: 0,
      high: 0,
      low: 0,
      prevClose: 0,
      change: 0,
      changePct: 0,
      timestamp: '',
      feedLive: false,
    },
  };

  constructor(private readonly callbacks: ZebuMarketDataCallbacks, wsUrl?: string) {
    this.wsUrl = wsUrl || process.env.ZEBU_WS_URL || 'wss://go.mynt.in/NorenWSTP/';
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSpotTelemetry(): Record<ZeroHeroIndex, SpotMarketTelemetry> {
    return {
      NIFTY: { ...this.spots.NIFTY },
      SENSEX: { ...this.spots.SENSEX },
    };
  }

  getSpotCandles(index: ZeroHeroIndex) {
    return [...(this.spotHistory.get(index) ?? [])];
  }

  /**
   * Starts or refreshes the NorenWSTP WebSocket session using a connected Zebu account's token.
   */
  connectWithSession(creds: { uid: string; actid: string; susertoken: string }): void {
    this.credentials = creds;
    this.reconnectAttempt = 0;
    this.openSocket();
  }

  subscribeOption(meta: OptionSubscriptionMeta): void {
    const key = `${meta.exchange}|${meta.token}`;
    this.optionMetaByKey.set(key, meta);
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
      this.ws.send(JSON.stringify({ t: 't', k: key }));
    }
  }

  stop(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.candleFlushTimer) {
      clearInterval(this.candleFlushTimer);
      this.candleFlushTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.spots.NIFTY.feedLive = false;
    this.spots.SENSEX.feedLive = false;
  }

  private openSocket(): void {
    if (!this.credentials) return;
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // ignore
      }
    }

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      if (!this.credentials) return;
      ws.send(
        JSON.stringify({
          t: 'c',
          uid: this.credentials.uid,
          actid: this.credentials.actid,
          susertoken: this.credentials.susertoken,
          source: 'API',
        })
      );
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, string>;
        if (msg.t === 'ck') {
          if (msg.s === 'OK') {
            this.connected = true;
            this.reconnectAttempt = 0;
            this.callbacks.onFeedStatusChange(true, 'Zebu NorenWSTP WebSocket authenticated.');
            this.subscribeAll();
            this.startHeartbeat();
            this.startCandleFlushTimer();
          } else {
            this.connected = false;
            this.callbacks.onFeedStatusChange(false, `Zebu NorenWSTP auth failed: ${msg.s || 'ERR'}`);
          }
          return;
        }

        if (msg.t === 'tk' || msg.t === 'tf') {
          this.handleTickMessage(msg);
        }
      } catch {
        // Ignore malformed tick frames
      }
    });

    ws.on('error', () => {
      this.connected = false;
    });

    ws.on('close', () => {
      this.connected = false;
      this.spots.NIFTY.feedLive = false;
      this.spots.SENSEX.feedLive = false;
      this.callbacks.onFeedStatusChange(false, 'Zebu NorenWSTP disconnected; scheduling reconnect.');
      this.scheduleReconnect();
    });
  }

  private subscribeAll(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const keys = ['NSE|26000', 'BSE|1', ...Array.from(this.optionMetaByKey.keys())];
    this.ws.send(JSON.stringify({ t: 't', k: keys.join('#') }));
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ t: 'h' }));
      }
    }, 25_000);
  }

  private startCandleFlushTimer(): void {
    if (this.candleFlushTimer) clearInterval(this.candleFlushTimer);
    this.candleFlushTimer = setInterval(() => {
      this.flushRolledOverCandles(Date.now());
    }, 1000);
  }

  flushRolledOverCandles(nowMs: number): void {
    const currentMinuteSec = Math.floor(nowMs / 60_000) * 60;
    for (const [index, cur] of this.spotCandles.entries()) {
      if (cur.minuteSec < currentMinuteSec) {
        const completed = {
          time: cur.minuteSec,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
        };
        const hist = this.spotHistory.get(index) ?? [];
        hist.push(completed);
        if (hist.length > 500) hist.shift();
        this.spotHistory.set(index, hist);
        this.callbacks.onSpotCandle(index, completed);
        this.spotCandles.delete(index);
      }
    }
    for (const [key, cur] of this.optionCandles.entries()) {
      if (cur.minuteSec < currentMinuteSec) {
        const meta = this.optionMetaByKey.get(key);
        if (meta) {
          this.callbacks.onOptionCandleComplete({
            index: meta.index,
            token: meta.token,
            contract: meta.contract,
            side: meta.side,
            time: cur.minuteSec,
            open: cur.open,
            high: cur.high,
            low: cur.low,
            close: cur.close,
            isComplete: true,
          });
        }
        this.optionCandles.delete(key);
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.credentials) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delayMs = Math.min(15_000, 2000 * Math.pow(1.5, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.openSocket();
    }, delayMs);
  }

  private handleTickMessage(msg: Record<string, string>): void {
    const exch = msg.e;
    const token = msg.tk;
    const ltp = Number(msg.lp);
    if (!exch || !token || !Number.isFinite(ltp) || ltp <= 0) return;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const minuteSec = Math.floor(nowMs / 60_000) * 60;
    const key = `${exch}|${token}`;

    // 1. Underlying Spot Index Tick (NIFTY or SENSEX)
    if (key === 'NSE|26000' || key === 'BSE|1') {
      const idx: ZeroHeroIndex = key === 'NSE|26000' ? 'NIFTY' : 'SENSEX';
      const spot = this.spots[idx];
      spot.ltp = ltp;
      if (msg.o && Number(msg.o) > 0) spot.open = Number(msg.o);
      if (msg.h && Number(msg.h) > 0) spot.high = Number(msg.h);
      if (msg.l && Number(msg.l) > 0) spot.low = Number(msg.l);
      if (msg.c && Number(msg.c) > 0) spot.prevClose = Number(msg.c);
      if (spot.prevClose > 0) {
        spot.change = Number((spot.ltp - spot.prevClose).toFixed(2));
        spot.changePct = Number(((spot.change / spot.prevClose) * 100).toFixed(2));
      }
      spot.timestamp = nowIso;
      spot.feedLive = true;

      this.callbacks.onSpotTick({ ...spot });
      this.updateSpotCandle(idx, minuteSec, ltp);
      return;
    }

    // 2. Option Contract Tick (CE or PE)
    const meta = this.optionMetaByKey.get(key);
    if (meta) {
      this.callbacks.onOptionTick(meta, ltp, nowIso);
      this.updateOptionCandle(key, meta, minuteSec, ltp);
    }
  }

  private updateSpotCandle(index: ZeroHeroIndex, minuteSec: number, ltp: number): void {
    const cur = this.spotCandles.get(index);
    if (!cur || cur.minuteSec !== minuteSec) {
      if (cur && cur.minuteSec < minuteSec) {
        const completed = {
          time: cur.minuteSec,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
        };
        const hist = this.spotHistory.get(index) ?? [];
        hist.push(completed);
        if (hist.length > 500) hist.shift();
        this.spotHistory.set(index, hist);
        this.callbacks.onSpotCandle(index, completed);
      }
      const fresh: ActiveCandle = { minuteSec, open: ltp, high: ltp, low: ltp, close: ltp };
      this.spotCandles.set(index, fresh);
      this.callbacks.onSpotCandle(index, {
        time: fresh.minuteSec,
        open: fresh.open,
        high: fresh.high,
        low: fresh.low,
        close: fresh.close,
      });
      return;
    }

    cur.high = Math.max(cur.high, ltp);
    cur.low = Math.min(cur.low, ltp);
    cur.close = ltp;
    this.callbacks.onSpotCandle(index, {
      time: cur.minuteSec,
      open: cur.open,
      high: cur.high,
      low: cur.low,
      close: cur.close,
    });
  }

  private updateOptionCandle(
    key: string,
    meta: OptionSubscriptionMeta,
    minuteSec: number,
    ltp: number
  ): void {
    const cur = this.optionCandles.get(key);
    if (!cur || cur.minuteSec !== minuteSec) {
      if (cur && cur.minuteSec < minuteSec) {
        this.callbacks.onOptionCandleComplete({
          index: meta.index,
          token: meta.token,
          contract: meta.contract,
          side: meta.side,
          time: cur.minuteSec,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
          isComplete: true,
        });
      }
      this.optionCandles.set(key, { minuteSec, open: ltp, high: ltp, low: ltp, close: ltp });
      return;
    }

    cur.high = Math.max(cur.high, ltp);
    cur.low = Math.min(cur.low, ltp);
    cur.close = ltp;
  }
}
