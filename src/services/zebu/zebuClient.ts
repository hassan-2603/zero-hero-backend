import crypto from 'node:crypto';
import type { IInstrumentMasterProvider, InstrumentMasterRecord } from '../strategies/zeroHero/expiryResolver.js';
import type {
  AccountSlot,
  BrokerAccountSnapshot,
  BrokerOpenOrderSnapshot,
  BrokerOrderRequest,
  BrokerOrderResponse,
  BrokerPositionSnapshot,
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

    const prctyp = req.policy === 'MARKET' ? 'MKT' : 'LMT';
    const ret = req.policy === 'LIMIT_IOC' ? 'IOC' : 'DAY';
    const prc = req.policy === 'MARKET' ? '0' : String(req.referencePrice ?? 0);

    const data = await this.postNoren<{
      stat?: string;
      norenordno?: string;
      emsg?: string;
    }>(
      'PlaceOrder',
      {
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
      },
      s.sessionToken
    );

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
      Array<{ tsym?: string; token?: string; netqty?: string; netavgprc?: string }>
    >('PositionBook', { uid: s.clientId, actid: s.accountId || s.clientId }, s.sessionToken);

    if (!Array.isArray(rows)) return [];
    return rows
      .filter((r) => Number(r.netqty ?? 0) !== 0)
      .map((r) => ({
        accountSlot,
        contract: r.tsym || '',
        token: r.token || '',
        netQty: Number(r.netqty ?? 0),
        avgPrice: Number(r.netavgprc ?? 0),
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
        qty?: string;
        fillshares?: string;
        avgprc?: string;
        status?: string;
        rejreason?: string;
      }>
    >('OrderBook', { uid: s.clientId }, s.sessionToken);

    if (!Array.isArray(rows)) return [];
    return rows.map((r) => ({
      accountSlot,
      brokerOrderId: r.norenordno || '',
      contract: r.tsym || '',
      side: r.trantype === 'S' ? 'SELL' : 'BUY',
      requestedQty: Number(r.qty ?? 0),
      filledQty: Number(r.fillshares ?? 0),
      avgFillPrice: r.avgprc ? Number(r.avgprc) : null,
      status:
        (r.status || '').toUpperCase() === 'COMPLETE'
          ? 'COMPLETE'
          : (r.status || '').toUpperCase() === 'REJECTED'
            ? 'REJECTED'
            : 'OPEN',
      rejectionReason: r.rejreason ?? null,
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
