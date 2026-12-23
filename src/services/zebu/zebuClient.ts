import crypto from 'node:crypto';
import type { IInstrumentMasterProvider, InstrumentMasterRecord } from '../strategies/zeroHero/expiryResolver.js';
import type {
  AccountSlot,
  BrokerAccountSnapshot,
  BrokerOpenOrderSnapshot,
  BrokerOrderRequest,
  BrokerOrderResponse,
  BrokerOrderType,
  BrokerPositionSnapshot,
  BrokerTradeSnapshot,
  IBrokerExecutionAdapter,
  ZeroHeroIndex,
} from '../strategies/zeroHero/zeroHeroTypes.js';

export interface ZebuAccountPublicStatus {
  accountSlot: AccountSlot;
  connected: boolean;
  executionEnabled: boolean;
  maskedClientId: string | null;
  maskedAccountId: string | null;
  brokerName: string;
  enabledExchanges: string[];
  segmentStatus: string;
  availableMargin: number;
  lastVerified: string | null;
}

interface ZebuAccountSession {
  slot: AccountSlot;
  connected: boolean;
  executionEnabled: boolean;
  clientId: string | null;
  accountId: string | null;
  sessionToken: string | null;
  enabledExchanges: string[];
  segmentStatus: string;
  availableMargin: number;
  lastVerified: string | null;
}

function maskId(raw: string | null): string | null {
  if (!raw) return null;
  if (raw.length <= 4) return '****';
  return `${raw.slice(0, 2)}${'*'.repeat(Math.max(2, raw.length - 4))}${raw.slice(-2)}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * RFC 6238 Base32 TOTP generator for Legacy QuickAuth when TOTP Secret is supplied.
 */
function generateTotpFromBase32(secret: string, timeStepSec = 30): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);
  const counter = Math.floor(Date.now() / 1000 / timeStepSec);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

/**
 * 4-Account Zebu MYNT Broker Client.
 * Holds session tokens strictly in backend memory (never persisted in browser storage).
 */
export class ZebuBrokerManager implements IBrokerExecutionAdapter, IInstrumentMasterProvider {
  private readonly apiBase: string;
  private readonly oauthTokenUrl: string;
  private readonly sessions = new Map<AccountSlot, ZebuAccountSession>();
  private instrumentMasterCache: InstrumentMasterRecord[] = [];

  constructor(options?: { apiBase?: string; oauthTokenUrl?: string }) {
    this.apiBase = (options?.apiBase || process.env.ZEBU_API_BASE || 'https://api.zebull.in/NorenWClientTP').replace(/\/+$/, '');
    this.oauthTokenUrl =
      options?.oauthTokenUrl ||
      process.env.ZEBU_OAUTH_TOKEN_URL ||
      'https://go.mynt.in/NorenWClientTP/GenAcsTok';

    for (const slot of [1, 2, 3, 4] as const) {
      this.sessions.set(slot, {
        slot,
        connected: false,
        executionEnabled: false,
        clientId: null,
        accountId: null,
        sessionToken: null,
        enabledExchanges: [],
        segmentStatus: 'Not Verified',
        availableMargin: 0,
        lastVerified: null,
      });
    }
  }

  private toPublicStatus(s: ZebuAccountSession): ZebuAccountPublicStatus {
    return {
      accountSlot: s.slot,
      connected: s.connected,
      executionEnabled: s.executionEnabled,
      maskedClientId: maskId(s.clientId),
      maskedAccountId: maskId(s.accountId),
      brokerName: 'Zebu MYNT',
      enabledExchanges: [...s.enabledExchanges],
      segmentStatus: s.segmentStatus,
      availableMargin: s.availableMargin,
      lastVerified: s.lastVerified,
    };
  }

  getAllPublicStatuses(): ZebuAccountPublicStatus[] {
    return ([1, 2, 3, 4] as const).map((slot) => this.toPublicStatus(this.sessions.get(slot)!));
  }

  /**
   * Returns server-side session credentials for the first connected Zebu account
   * to power the autonomous NorenWSTP WebSocket feed (never exposed over HTTP).
   */
  getPrimaryActiveCredentials(): { uid: string; actid: string; susertoken: string } | null {
    for (const slot of [1, 2, 3, 4] as const) {
      const s = this.sessions.get(slot)!;
      if (s.connected && s.clientId && s.sessionToken) {
        return {
          uid: s.clientId,
          actid: s.accountId || s.clientId,
          susertoken: s.sessionToken,
        };
      }
    }
    return null;
  }

  /**
   * Queries Zebu MYNT GetOptionChain + GetQuotes for autonomous 14:30 IST observation.
   */
  async fetchOptionChainQuotes(params: {
    index: ZeroHeroIndex;
    expiryDate: string;
    spotPrice: number;
  }): Promise<Array<import('../strategies/zeroHero/zeroHeroTypes.js').OptionContractQuote>> {
    const creds = this.getPrimaryActiveCredentials();
    if (!creds || params.spotPrice <= 0) return [];
    const exchange: 'NFO' | 'BFO' = params.index === 'SENSEX' ? 'BFO' : 'NFO';
    const searchText = params.index === 'SENSEX' ? 'SENSEX' : 'NIFTY';

    try {
      const search = await this.postNoren<{
        stat?: string;
        values?: Array<{ tsym?: string; token?: string; ls?: string; ti?: string; optt?: string }>;
      }>('SearchScrip', { uid: creds.uid, stext: searchText, exch: exchange }, creds.susertoken);

      const firstOpt = search.values?.find((v) => v.optt === 'CE' || v.optt === 'PE');
      if (!firstOpt?.tsym) return [];

      const chain = await this.postNoren<{
        stat?: string;
        values?: Array<{
          tsym?: string;
          token?: string;
          strprc?: string;
          optt?: string;
          ls?: string;
          ti?: string;
          lp?: string;
        }>;
      }>(
        'GetOptionChain',
        {
          uid: creds.uid,
          tsym: firstOpt.tsym,
          exch: exchange,
          strprc: String(Math.round(params.spotPrice)),
          cnt: '15',
        },
        creds.susertoken
      );

      if (chain.stat !== 'Ok' || !Array.isArray(chain.values)) return [];
      const nowMs = Date.now();
      return chain.values
        .filter((v) => (v.optt === 'CE' || v.optt === 'PE') && v.tsym && v.token && Number(v.lp) > 0)
        .map((v) => ({
          index: params.index,
          expiryDate: params.expiryDate,
          exchange,
          contract: v.tsym!,
          token: v.token!,
          strike: Number(v.strprc ?? 0),
          side: v.optt as 'CE' | 'PE',
          ltp: Number(v.lp),
          lotSize: Number(v.ls ?? (params.index === 'SENSEX' ? 20 : 75)),
          tickSize: Number(v.ti ?? 0.05),
          timestampMs: nowMs,
          source: 'ZEBU_NOREN_LIVE',
        }));
    } catch {
      return [];
    }
  }

  toggleExecution(slot: AccountSlot, enabled: boolean): ZebuAccountPublicStatus {
    const s = this.sessions.get(slot)!;
    s.executionEnabled = enabled;
    return this.toPublicStatus(s);
  }

  disconnect(slot: AccountSlot): ZebuAccountPublicStatus {
    const s = this.sessions.get(slot)!;
    s.connected = false;
    s.clientId = null;
    s.accountId = null;
    s.sessionToken = null;
    s.enabledExchanges = [];
    s.segmentStatus = 'Disconnected';
    s.availableMargin = 0;
    s.lastVerified = null;
    return this.toPublicStatus(s);
  }

  private async postNoren<T>(endpoint: string, jData: Record<string, unknown>, jKey?: string): Promise<T> {
    const body = `jData=${encodeURIComponent(JSON.stringify(jData))}${
      jKey ? `&jKey=${encodeURIComponent(jKey)}` : ''
    }`;
    const res = await fetch(`${this.apiBase}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      throw new Error(`Zebu MYNT HTTP ${res.status} on ${endpoint}`);
    }
    return (await res.json()) as T;
  }

  async connectOAuth(params: {
    accountSlot: AccountSlot;
    clientId: string;
    oauthClientId: string;
    apiSecret: string;
    authCode: string;
  }): Promise<ZebuAccountPublicStatus> {
    const { accountSlot, clientId, oauthClientId, apiSecret, authCode } = params;
    const checksum = sha256Hex(`${oauthClientId}${apiSecret}${authCode}`);
    const payload = {
      code: authCode,
      checksum,
      uid: clientId.toUpperCase(),
    };

    const res = await fetch(this.oauthTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `jData=${encodeURIComponent(JSON.stringify(payload))}`,
    });

    if (!res.ok) {
      throw new Error(`Zebu OAuth token exchange failed (HTTP ${res.status}).`);
    }

    const data = (await res.json()) as {
      stat?: string;
      access_token?: string;
      susertoken?: string;
      actid?: string;
      exarr?: string[];
      emsg?: string;
    };

    const token = data.access_token || data.susertoken;
    if (!token || data.stat === 'Not_Ok') {
      throw new Error(data.emsg || 'Zebu MYNT OAuth rejected the authorization code or secret.');
    }

    const s = this.sessions.get(accountSlot)!;
    s.connected = true;
    s.clientId = clientId.toUpperCase();
    s.accountId = data.actid || clientId.toUpperCase();
    s.sessionToken = token;
    s.enabledExchanges = Array.isArray(data.exarr) ? data.exarr : ['NFO', 'BFO', 'NSE', 'BSE'];
    s.segmentStatus = 'Verified (OAuth 2.0)';
    s.lastVerified = new Date().toISOString();

    await this.refreshMargin(accountSlot);
    return this.toPublicStatus(s);
  }

  async connectLegacy(params: {
    accountSlot: AccountSlot;
    clientId: string;
    password: string;
    apiKey: string;
    vendorCode: string;
    totpMode: 'SECRET' | 'OTP';
    totpSecret?: string;
    totpCode?: string;
  }): Promise<ZebuAccountPublicStatus> {
    const uid = params.clientId.toUpperCase();
    const factor2 =
      params.totpMode === 'SECRET'
        ? generateTotpFromBase32(params.totpSecret || '')
        : (params.totpCode || '').trim();

    const jData = {
      apkversion: '1.0.0',
      uid,
      pwd: sha256Hex(params.password),
      factor2,
      vc: params.vendorCode,
      appkey: sha256Hex(`${uid}|${params.apiKey}`),
      imei: 'zero-hero-terminal',
      source: 'API',
    };

    const data = await this.postNoren<{
      stat?: string;
      susertoken?: string;
      actid?: string;
      exarr?: string[];
      emsg?: string;
    }>('QuickAuth', jData);

    if (data.stat !== 'Ok' || !data.susertoken) {
      throw new Error(data.emsg || 'Zebu MYNT QuickAuth authentication failed.');
    }

    const s = this.sessions.get(params.accountSlot)!;
    s.connected = true;
    s.clientId = uid;
    s.accountId = data.actid || uid;
    s.sessionToken = data.susertoken;
    s.enabledExchanges = Array.isArray(data.exarr) ? data.exarr : ['NFO', 'BFO'];
    s.segmentStatus = 'Verified (QuickAuth)';
    s.lastVerified = new Date().toISOString();

    await this.refreshMargin(params.accountSlot);
    return this.toPublicStatus(s);
  }

  async refreshMargin(slot?: AccountSlot): Promise<ZebuAccountPublicStatus[]> {
    const targets: AccountSlot[] = slot ? [slot] : [1, 2, 3, 4];
    for (const sId of targets) {
      const s = this.sessions.get(sId)!;
      if (!s.connected || !s.sessionToken || !s.clientId) continue;
      try {
        const res = await this.postNoren<{
          stat?: string;
          cash?: string;
          collateral?: string;
          marginused?: string;
        }>('Limits', { uid: s.clientId, actid: s.accountId || s.clientId }, s.sessionToken);
        if (res.stat === 'Ok') {
          const cash = Number(res.cash ?? 0);
          const collateral = Number(res.collateral ?? 0);
          const used = Number(res.marginused ?? 0);
          s.availableMargin = Math.max(0, Number((cash + collateral - used).toFixed(2)));
          s.lastVerified = new Date().toISOString();
        }
      } catch {
        // Keep last verified margin if limits endpoint temporarily errors
      }
    }
    return this.getAllPublicStatuses();
  }

  // ---- IBrokerExecutionAdapter ----

  async getAccountSnapshots(): Promise<BrokerAccountSnapshot[]> {
    return ([1, 2, 3, 4] as const).map((slot) => {
      const s = this.sessions.get(slot)!;
      return {
        accountSlot: slot,
        connected: s.connected,
        executionEnabled: s.executionEnabled,
        availableMargin: s.availableMargin,
        maskedClientId: maskId(s.clientId),
      };
    });
  }

  async placeOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    const s = this.sessions.get(req.accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) {
      return {
        accepted: false,
        brokerOrderId: null,
        status: 'REJECTED',
        filledQty: 0,
        avgFillPrice: null,
        rejectionReason: `Account ${req.accountSlot} is not connected to Zebu MYNT.`,
      };
    }

    const prctyp: BrokerOrderType =
      req.orderType ?? (req.policy === 'MARKET' ? 'MKT' : 'LMT');
    const ret =
      prctyp === 'SL-LMT' ? 'DAY' : req.policy === 'LIMIT_IOC' ? 'IOC' : 'DAY';
    const prc =
      prctyp === 'MKT'
        ? '0'
        : String(req.limitPrice ?? req.referencePrice ?? 0);

    const jData: Record<string, unknown> = {
      uid: s.clientId,
      actid: s.accountId || s.clientId,
      exch: req.exchange,
      tsym: req.contract,
      qty: String(req.quantity),
      prc,
      prd: 'M', // NRML / Normal F&O
      trantype: req.side === 'BUY' ? 'B' : 'S',
      prctyp,
      ret,
      remarks: req.clientIntentId.slice(0, 64),
    };
    if (prctyp === 'SL-LMT' && req.triggerPrice !== undefined) {
      jData.trgprc = String(req.triggerPrice);
    }

    const data = await this.postNoren<{
      stat?: string;
      norenordno?: string;
      emsg?: string;
    }>('PlaceOrder', jData, s.sessionToken);

    if (data.stat !== 'Ok' || !data.norenordno) {
      return {
        accepted: false,
        brokerOrderId: null,
        status: 'REJECTED',
        filledQty: 0,
        avgFillPrice: null,
        rejectionReason: data.emsg || 'Zebu MYNT rejected the order.',
      };
    }

    // Never assume HTTP Ok means filled — immediately query OrderStatus
    const statusSnap = await this.getOrderStatus(req.accountSlot, data.norenordno);
    return {
      accepted: true,
      brokerOrderId: data.norenordno,
      status: statusSnap?.status ?? 'OPEN',
      filledQty: statusSnap?.filledQty ?? 0,
      avgFillPrice: statusSnap?.avgFillPrice ?? null,
      rejectionReason: statusSnap?.rejectionReason ?? null,
    };
  }

  async cancelOrder(
    accountSlot: AccountSlot,
    brokerOrderId: string
  ): Promise<{ cancelled: boolean; reason?: string }> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) {
      return { cancelled: false, reason: 'Account disconnected' };
    }
    const data = await this.postNoren<{ stat?: string; emsg?: string }>(
      'CancelOrder',
      { uid: s.clientId, norenordno: brokerOrderId },
      s.sessionToken
    );
    return { cancelled: data.stat === 'Ok', reason: data.emsg };
  }

  async getOrderStatus(
    accountSlot: AccountSlot,
    brokerOrderId: string
  ): Promise<BrokerOpenOrderSnapshot | null> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) return null;
    const rows = await this.postNoren<
      Array<{
        norenordno?: string;
        tsym?: string;
        trantype?: string;
        qty?: string;
        fillshares?: string;
        avgprc?: string;
        status?: string;
        rejreason?: string;
      }>
    >('SingleOrdHist', { uid: s.clientId, norenordno: brokerOrderId }, s.sessionToken);

    if (!Array.isArray(rows) || rows.length === 0) return null;
    const latest = rows[0];
    const rawStatus = (latest.status || '').toUpperCase();
    const status =
      rawStatus === 'COMPLETE'
        ? 'COMPLETE'
        : rawStatus === 'REJECTED'
          ? 'REJECTED'
          : rawStatus === 'CANCELED' || rawStatus === 'CANCELLED'
            ? 'CANCELLED'
            : 'OPEN';

    return {
      accountSlot,
      brokerOrderId,
      contract: latest.tsym || '',
      side: latest.trantype === 'S' ? 'SELL' : 'BUY',
      requestedQty: Number(latest.qty ?? 0),
      filledQty: Number(latest.fillshares ?? 0),
      avgFillPrice: latest.avgprc ? Number(latest.avgprc) : null,
      status,
      rejectionReason: latest.rejreason ?? null,
    };
  }

  async getOpenPositions(accountSlot: AccountSlot): Promise<BrokerPositionSnapshot[]> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) return [];
    const rows = await this.postNoren<
      Array<{
        tsym?: string;
        token?: string;
        netqty?: string;
        netavgprc?: string;
        daybuyavgprc?: string;
        daysellavgprc?: string;
      }>
    >('PositionBook', { uid: s.clientId, actid: s.accountId || s.clientId }, s.sessionToken);

    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      accountSlot,
      contract: r.tsym || '',
      token: r.token || '',
      netQty: Number(r.netqty ?? 0),
      avgPrice: Number(r.netavgprc ?? r.daybuyavgprc ?? 0),
      dayBuyAvgPrice: r.daybuyavgprc ? Number(r.daybuyavgprc) : undefined,
      daySellAvgPrice: r.daysellavgprc ? Number(r.daysellavgprc) : undefined,
    }));
  }

  async getOpenOrders(accountSlot: AccountSlot): Promise<BrokerOpenOrderSnapshot[]> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) return [];
    const rows = await this.postNoren<
      Array<{
        norenordno?: string;
        tsym?: string;
        trantype?: string;
        prctyp?: string;
        prc?: string;
        trgprc?: string;
        qty?: string;
        fillshares?: string;
        avgprc?: string;
        status?: string;
        rejreason?: string;
      }>
    >('OrderBook', { uid: s.clientId }, s.sessionToken);

    if (!Array.isArray(rows)) return [];
    return rows.map((r) => {
      const rawStatus = (r.status || '').toUpperCase();
      const requestedQty = Number(r.qty ?? 0);
      const filledQty = Number(r.fillshares ?? 0);
      const status =
        rawStatus === 'COMPLETE'
          ? 'COMPLETE'
          : rawStatus === 'REJECTED'
            ? 'REJECTED'
            : rawStatus === 'CANCELED' || rawStatus === 'CANCELLED'
              ? 'CANCELLED'
              : filledQty > 0 && filledQty < requestedQty
                ? 'PARTIAL'
                : rawStatus === 'TRIGGER_PENDING' || rawStatus === 'PENDING'
                  ? 'PENDING'
                  : 'OPEN';

      const rawType = (r.prctyp || '').toUpperCase();
      const orderType: BrokerOrderType =
        rawType === 'SL-LMT' ? 'SL-LMT' : rawType === 'MKT' ? 'MKT' : 'LMT';

      return {
        accountSlot,
        brokerOrderId: r.norenordno || '',
        contract: r.tsym || '',
        side: r.trantype === 'S' ? 'SELL' : 'BUY',
        orderType,
        limitPrice: r.prc ? Number(r.prc) : null,
        triggerPrice: r.trgprc ? Number(r.trgprc) : null,
        requestedQty,
        filledQty,
        avgFillPrice: r.avgprc ? Number(r.avgprc) : null,
        status,
        rejectionReason: r.rejreason ?? null,
      };
    });
  }

  async getTradeBook(accountSlot: AccountSlot): Promise<BrokerTradeSnapshot[]> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) return [];
    const rows = await this.postNoren<
      Array<{
        norenordno?: string;
        tsym?: string;
        trantype?: string;
        flqty?: string;
        flprc?: string;
        fltm?: string;
      }>
    >('TradeBook', { uid: s.clientId, actid: s.accountId || s.clientId }, s.sessionToken);

    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      accountSlot,
      brokerOrderId: r.norenordno || '',
      contract: r.tsym || '',
      side: r.trantype === 'S' ? 'SELL' : 'BUY',
      quantity: Number(r.flqty ?? 0),
      price: Number(r.flprc ?? 0),
      timestamp: r.fltm,
    }));
  }

  // ---- IInstrumentMasterProvider ----

  setInstrumentMasterCache(records: InstrumentMasterRecord[]): void {
    this.instrumentMasterCache = records;
  }

  async getUpcomingExpiries(index: ZeroHeroIndex): Promise<InstrumentMasterRecord[]> {
    return this.instrumentMasterCache.filter((r) => r.index === index);
  }
}
