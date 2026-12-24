import crypto from 'node:crypto';
import { computeNext6amISTExpiryUtc, type CryptoVault } from '../security/cryptoVault.js';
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
import type { IZebuCredentialsRepository } from './zebuCredentialsRepository.js';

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
  cash?: number;
  payin?: number;
  collateral?: number;
  marginUsed?: number;
  hasSavedCredentials?: boolean;
  sessionExpiresAt?: string | null;
  lastVerified: string | null;
}

interface ZebuAccountSession {
  slot: AccountSlot;
  connected: boolean;
  executionEnabled: boolean;
  clientId: string | null;
  accountId: string | null;
  sessionToken: string | null;
  sessionExpiresAt: string | null;
  enabledExchanges: string[];
  segmentStatus: string;
  availableMargin: number;
  cash: number;
  payin: number;
  collateral: number;
  marginUsed: number;
  hasSavedCredentials: boolean;
  lastVerified: string | null;
}

interface PersistedSessionBundle {
  uid: string;
  actid: string;
  susertoken: string;
  exarr: string[];
  segmentStatus: string;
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
  private readonly vault?: CryptoVault;
  private readonly credsRepo?: IZebuCredentialsRepository;
  private instrumentMasterCache: InstrumentMasterRecord[] = [];

  constructor(options?: {
    apiBase?: string;
    oauthTokenUrl?: string;
    vault?: CryptoVault;
    credsRepo?: IZebuCredentialsRepository;
  }) {
    this.apiBase = (options?.apiBase || process.env.ZEBU_API_BASE || 'https://go.mynt.in/NorenWClientTP').replace(/\/+$/, '');
    this.oauthTokenUrl =
      options?.oauthTokenUrl ||
      process.env.ZEBU_OAUTH_TOKEN_URL ||
      'https://go.mynt.in/NorenWClientTP/GenAcsTok';
    this.vault = options?.vault;
    this.credsRepo = options?.credsRepo;

    for (const slot of [1, 2, 3, 4] as const) {
      this.sessions.set(slot, {
        slot,
        connected: false,
        executionEnabled: false,
        clientId: null,
        accountId: null,
        sessionToken: null,
        sessionExpiresAt: null,
        enabledExchanges: [],
        segmentStatus: 'Not Verified',
        availableMargin: 0,
        cash: 0,
        payin: 0,
        collateral: 0,
        marginUsed: 0,
        hasSavedCredentials: false,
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
      cash: s.cash,
      payin: s.payin,
      collateral: s.collateral,
      marginUsed: s.marginUsed,
      hasSavedCredentials: s.hasSavedCredentials,
      sessionExpiresAt: s.sessionExpiresAt,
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
   * Queries Zebu MYNT GetOptionChain for autonomous 14:30 IST observation.
   * Uses exact symname matching (NIFTY for NFO, BSXOPT for BFO SENSEX) so
   * NIFTYFPI / SENSEX50 contracts are never accidentally selected.
   */
  async fetchOptionChainQuotes(params: {
    index: ZeroHeroIndex;
    expiryDate: string;
    spotPrice: number;
  }): Promise<Array<import('../strategies/zeroHero/zeroHeroTypes.js').OptionContractQuote>> {
    const creds = this.getPrimaryActiveCredentials();
    if (!creds || params.spotPrice <= 0) return [];
    const exchange: 'NFO' | 'BFO' = params.index === 'SENSEX' ? 'BFO' : 'NFO';
    const expectedSymname = params.index === 'SENSEX' ? 'BSXOPT' : 'NIFTY';
    const atmApprox =
      params.index === 'SENSEX'
        ? Math.round(params.spotPrice / 100) * 100
        : Math.round(params.spotPrice / 50) * 50;
    const searchText = `${params.index} ${atmApprox} CE`;

    try {
      const search = await this.postNoren<{
        stat?: string;
        values?: Array<Record<string, unknown>>;
      }>('SearchScrip', { uid: creds.uid, stext: searchText, exch: exchange }, creds.susertoken);

      const candidates = (Array.isArray(search.values) ? search.values : []).filter(
        (v) =>
          String(v.symname ?? '').toUpperCase() === expectedSymname &&
          (v.optt === 'CE' || v.optt === 'PE') &&
          typeof v.tsym === 'string'
      );

      // Match exact expiryDate if present in SearchScrip exd (DD-MMM-YYYY)
      const months: Record<string, string> = {
        JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
        JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12',
      };
      const matchExpiry = (v: Record<string, unknown>): boolean => {
        const exd = typeof v.exd === 'string' ? v.exd.trim().toUpperCase() : '';
        const m = /^(\d{1,2})-([A-Z]{3})-(\d{4})$/.exec(exd);
        if (!m || !months[m[2]]) return false;
        return `${m[3]}-${months[m[2]]}-${m[1].padStart(2, '0')}` === params.expiryDate;
      };

      const firstOpt = candidates.find(matchExpiry) ?? candidates[0];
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
          tsym: String(firstOpt.tsym),
          exch: exchange,
          strprc: String(atmApprox),
          cnt: '15',
        },
        creds.susertoken
      );

      if (chain.stat !== 'Ok' || !Array.isArray(chain.values)) return [];

      // Filter strictly to OTM CE (strike > spot) and OTM PE (strike < spot)
      const otmContracts = chain.values.filter((v) => {
        if ((v.optt !== 'CE' && v.optt !== 'PE') || !v.tsym || !v.token) return false;
        const strike = Number(v.strprc ?? 0);
        if (v.optt === 'CE') return strike > params.spotPrice;
        return strike < params.spotPrice;
      });

      // Zebu MYNT GetOptionChain does NOT include `lp` — fetch live LTP via GetQuotes for each OTM strike
      const quotes: Array<import('../strategies/zeroHero/zeroHeroTypes.js').OptionContractQuote> = [];
      const batchSize = 6;
      for (let i = 0; i < otmContracts.length; i += batchSize) {
        const batch = otmContracts.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          batch.map(async (v) => {
            let ltp = Number(v.lp ?? 0);
            if (!Number.isFinite(ltp) || ltp <= 0) {
              const q = await this.postNoren<{ stat?: string; lp?: string }>(
                'GetQuotes',
                { uid: creds.uid, exch: exchange, token: String(v.token) },
                creds.susertoken
              );
              if (q.stat === 'Ok' && Number(q.lp) > 0) {
                ltp = Number(q.lp);
              }
            }
            if (!Number.isFinite(ltp) || ltp <= 0) return null;
            return {
              index: params.index,
              expiryDate: params.expiryDate,
              exchange,
              contract: v.tsym!,
              token: v.token!,
              strike: Number(v.strprc ?? 0),
              side: v.optt as 'CE' | 'PE',
              ltp,
              lotSize: Number(v.ls ?? (params.index === 'SENSEX' ? 20 : 65)),
              tickSize: Number(v.ti ?? 0.05),
              timestampMs: Date.now(),
              source: 'ZEBU_GETQUOTES_LIVE',
            };
          })
        );
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value) {
            quotes.push(r.value);
          }
        }
      }
      return quotes;
    } catch {
      return [];
    }
  }

  toggleExecution(slot: AccountSlot, enabled: boolean): ZebuAccountPublicStatus {
    const s = this.sessions.get(slot)!;
    s.executionEnabled = enabled;
    return this.toPublicStatus(s);
  }

  async disconnect(slot: AccountSlot): Promise<ZebuAccountPublicStatus> {
    const s = this.sessions.get(slot)!;
    s.connected = false;
    s.sessionToken = null;
    s.sessionExpiresAt = null;
    s.enabledExchanges = [];
    s.segmentStatus = 'Disconnected';
    s.availableMargin = 0;
    s.cash = 0;
    s.payin = 0;
    s.collateral = 0;
    s.marginUsed = 0;
    s.lastVerified = null;
    // Clear ONLY active session token & expiry — keep encrypted saved credentials intact!
    if (this.credsRepo) {
      await this.credsRepo.clearSessionOnly(slot);
    }
    return this.toPublicStatus(s);
  }

  async deleteSavedCredentials(slot: AccountSlot): Promise<ZebuAccountPublicStatus> {
    const s = this.sessions.get(slot)!;
    s.hasSavedCredentials = false;
    s.clientId = null;
    s.accountId = null;
    await this.disconnect(slot);
    if (this.credsRepo) {
      await this.credsRepo.deleteCredentials(slot);
    }
    return this.toPublicStatus(s);
  }

  async getSlotsWithSavedCredentials(): Promise<AccountSlot[]> {
    if (!this.credsRepo) return [];
    const all = await this.credsRepo.getAll();
    return all
      .filter(
        (r) =>
          Boolean(r.clientId) &&
          Boolean(r.encryptedPassword) &&
          Boolean(r.encryptedApiKey) &&
          Boolean(r.encryptedTotpSecret)
      )
      .map((r) => r.accountSlot);
  }

  /**
   * Restart Recovery: restores any unexpired (now_utc < session_expires_at) encrypted
   * session bundle from PostgreSQL without re-calling QuickAuth, then refreshes /Limits.
   */
  async restoreUnexpiredSessionsOnBoot(now: Date = new Date()): Promise<AccountSlot[]> {
    if (!this.credsRepo || !this.vault) return [];
    const rows = await this.credsRepo.getAll();
    const restored: AccountSlot[] = [];

    for (const row of rows) {
      const s = this.sessions.get(row.accountSlot)!;
      s.hasSavedCredentials = Boolean(
        row.encryptedPassword && row.encryptedApiKey && row.encryptedTotpSecret
      );
      if (row.clientId) s.clientId = row.clientId;

      if (!row.encryptedSessionBundle || !row.sessionExpiresAt) continue;
      const expDate = new Date(row.sessionExpiresAt);
      if (Number.isNaN(expDate.getTime()) || now.getTime() >= expDate.getTime()) {
        // Expired at 06:00 AM IST — clear stale session token while preserving encrypted credentials
        await this.credsRepo.clearSessionOnly(row.accountSlot);
        continue;
      }

      try {
        const bundle = JSON.parse(
          this.vault.decrypt(row.encryptedSessionBundle)
        ) as PersistedSessionBundle;
        s.connected = true;
        s.clientId = bundle.uid;
        s.accountId = bundle.actid;
        s.sessionToken = bundle.susertoken;
        s.sessionExpiresAt = row.sessionExpiresAt;
        s.enabledExchanges = Array.isArray(bundle.exarr) ? bundle.exarr : ['NFO', 'BFO'];
        s.segmentStatus = bundle.segmentStatus || 'Restored Session';
        s.availableMargin = row.availableMargin;
        s.cash = row.cash;
        s.payin = row.payin;
        s.collateral = row.collateral;
        s.marginUsed = row.marginUsed;
        s.lastVerified = row.lastVerifiedAt;
        restored.push(row.accountSlot);
      } catch {
        await this.credsRepo.clearSessionOnly(row.accountSlot);
      }
    }

    for (const slot of restored) {
      await this.refreshMargin(slot);
    }

    return restored;
  }

  /**
   * Automated QuickAuth login using encrypted saved credentials from PostgreSQL.
   */
  async autoLoginFromSavedCredentials(
    slot: AccountSlot,
    now: Date = new Date()
  ): Promise<{ ok: boolean; status?: ZebuAccountPublicStatus; error?: string }> {
    if (!this.credsRepo || !this.vault) {
      return { ok: false, error: 'Encrypted credentials repository or vault not configured.' };
    }
    const row = await this.credsRepo.get(slot);
    if (
      !row ||
      !row.clientId ||
      !row.encryptedPassword ||
      !row.encryptedApiKey ||
      !row.encryptedTotpSecret
    ) {
      return { ok: false, error: `Account ${slot} has no saved encrypted credentials.` };
    }

    try {
      const password = this.vault.decrypt(row.encryptedPassword);
      const apiKey = this.vault.decrypt(row.encryptedApiKey);
      const totpSecret = this.vault.decrypt(row.encryptedTotpSecret);

      const status = await this.connectLegacy(
        {
          accountSlot: slot,
          clientId: row.clientId,
          password,
          apiKey,
          vendorCode: row.vendorCode || `${row.clientId}_U`,
          totpMode: 'SECRET',
          totpSecret,
          imei: row.imei,
        },
        now
      );
      return { ok: true, status };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'QuickAuth auto-login failed';
      await this.credsRepo.recordLoginError(slot, msg);
      return { ok: false, error: msg };
    }
  }

  private async postNoren<T>(endpoint: string, jData: Record<string, unknown>, jKey?: string): Promise<T> {
    // Zebu MYNT NorenWClientTP requires raw compact JSON (not URL-encoded)
    const compactJson = JSON.stringify(jData);
    const rawBody = jKey ? `jData=${compactJson}&jKey=${jKey}` : `jData=${compactJson}`;
    const res = await fetch(`${this.apiBase}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(rawBody, 'utf8'),
    });
    const text =
      typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // non-JSON error
    }
    if (!res.ok) {
      if (endpoint === 'PlaceOrder' || endpoint === 'CancelOrder') {
        return (parsed ?? { stat: 'Not_Ok', emsg: text.slice(0, 180) }) as T;
      }
      const emsg =
        parsed && typeof parsed === 'object' && 'emsg' in parsed
          ? String((parsed as { emsg?: string }).emsg)
          : text.slice(0, 180);
      throw new Error(emsg || `Zebu MYNT HTTP ${res.status} on ${endpoint}`);
    }
    return parsed as T;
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

  async connectLegacy(
    params: {
      accountSlot: AccountSlot;
      clientId: string;
      password: string;
      apiKey: string;
      vendorCode: string;
      totpMode: 'SECRET' | 'OTP';
      totpSecret?: string;
      totpCode?: string;
      imei?: string;
    },
    now: Date = new Date()
  ): Promise<ZebuAccountPublicStatus> {
    const uid = params.clientId.toUpperCase();
    const imei = params.imei || 'zero-hero-terminal';
    const factor2 =
      params.totpMode === 'SECRET'
        ? generateTotpFromBase32(params.totpSecret || '')
        : (params.totpCode || '').trim();

    // Persist encrypted credentials before/on login when TOTP secret is provided
    if (
      this.credsRepo &&
      this.vault &&
      params.totpMode === 'SECRET' &&
      params.totpSecret?.trim()
    ) {
      await this.credsRepo.saveCredentials({
        accountSlot: params.accountSlot,
        clientId: uid,
        vendorCode: params.vendorCode,
        imei,
        encryptedPassword: this.vault.encrypt(params.password),
        encryptedApiKey: this.vault.encrypt(params.apiKey),
        encryptedTotpSecret: this.vault.encrypt(params.totpSecret.trim()),
      });
      this.sessions.get(params.accountSlot)!.hasSavedCredentials = true;
    }

    const jData = {
      apkversion: '1.0.0',
      uid,
      pwd: sha256Hex(params.password),
      factor2,
      vc: params.vendorCode,
      appkey: sha256Hex(`${uid}|${params.apiKey}`),
      imei,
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

    const expiresAtIso = computeNext6amISTExpiryUtc(now).toISOString();
    const verifiedIso = now.toISOString();
    const exarr = Array.isArray(data.exarr) ? data.exarr : ['NFO', 'BFO'];
    const actid = data.actid || uid;

    const s = this.sessions.get(params.accountSlot)!;
    s.connected = true;
    s.clientId = uid;
    s.accountId = actid;
    s.sessionToken = data.susertoken;
    s.sessionExpiresAt = expiresAtIso;
    s.enabledExchanges = exarr;
    s.segmentStatus = 'Verified (QuickAuth)';
    s.lastVerified = verifiedIso;

    if (this.credsRepo && this.vault) {
      const bundle: PersistedSessionBundle = {
        uid,
        actid,
        susertoken: data.susertoken,
        exarr,
        segmentStatus: s.segmentStatus,
      };
      await this.credsRepo.saveSession({
        accountSlot: params.accountSlot,
        clientId: uid,
        encryptedSessionBundle: this.vault.encrypt(JSON.stringify(bundle)),
        sessionExpiresAt: expiresAtIso,
        lastVerifiedAt: verifiedIso,
      });
    }

    await this.refreshMargin(params.accountSlot);
    return this.toPublicStatus(s);
  }

  async refreshMargin(slot?: AccountSlot): Promise<ZebuAccountPublicStatus[]> {
    const targets: AccountSlot[] = slot ? [slot] : [1, 2, 3, 4];
    for (const sId of targets) {
      const s = this.sessions.get(sId)!;
      if (!s.connected || !s.sessionToken || !s.clientId) continue;
      // Enforce 06:00 AM IST session expiration cleanly
      if (s.sessionExpiresAt && Date.now() >= new Date(s.sessionExpiresAt).getTime()) {
        await this.disconnect(sId);
        continue;
      }
      try {
        const res = await this.postNoren<{
          stat?: string;
          cash?: string;
          payin?: string;
          brkcollamt?: string;
          collateral?: string;
          marginused?: string;
        }>('Limits', { uid: s.clientId, actid: s.accountId || s.clientId }, s.sessionToken);
        if (res.stat === 'Ok') {
          const cash = Number(res.cash ?? 0);
          const payin = Number(res.payin ?? 0);
          const collateral = Number(res.brkcollamt ?? res.collateral ?? 0);
          const marginUsed = Number(res.marginused ?? 0);
          const availableMargin = Math.max(
            0,
            Number((cash + payin + collateral - marginUsed).toFixed(2))
          );
          const verifiedIso = new Date().toISOString();
          s.cash = cash;
          s.payin = payin;
          s.collateral = collateral;
          s.marginUsed = marginUsed;
          s.availableMargin = availableMargin;
          s.lastVerified = verifiedIso;

          if (this.credsRepo) {
            await this.credsRepo.saveMargins({
              accountSlot: sId,
              availableMargin,
              cash,
              payin,
              collateral,
              marginUsed,
              lastVerifiedAt: verifiedIso,
            });
          }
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
      dscqty: '0',
      prc,
      prd: 'M', // NRML / Normal F&O
      trantype: req.side === 'BUY' ? 'B' : 'S',
      prctyp,
      ret,
      ordersource: 'API',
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

    // Never assume HTTP Ok means filled — poll SingleOrdHist (up to 3x 250ms for non-SL orders)
    if (prctyp === 'SL-LMT') {
      return {
        accepted: true,
        brokerOrderId: data.norenordno,
        status: 'PENDING',
        filledQty: 0,
        avgFillPrice: null,
        rejectionReason: null,
      };
    }

    let statusSnap: BrokerOpenOrderSnapshot | null = null;
    for (let poll = 0; poll < 3; poll += 1) {
      await new Promise((r) => setTimeout(r, 250));
      statusSnap = await this.getOrderStatus(req.accountSlot, data.norenordno);
      if (
        statusSnap &&
        (statusSnap.status === 'COMPLETE' ||
          statusSnap.status === 'REJECTED' ||
          statusSnap.status === 'CANCELLED')
      ) {
        break;
      }
    }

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

  async getLiveQuote(
    accountSlot: AccountSlot,
    exchange: 'NFO' | 'BFO',
    token: string
  ): Promise<number | null> {
    const s = this.sessions.get(accountSlot);
    const creds =
      s && s.connected && s.clientId && s.sessionToken
        ? { uid: s.clientId, susertoken: s.sessionToken }
        : this.getPrimaryActiveCredentials();
    if (!creds || !token) return null;
    try {
      const q = await this.postNoren<{ stat?: string; lp?: string }>(
        'GetQuotes',
        { uid: creds.uid, exch: exchange, token },
        creds.susertoken
      );
      const lp = Number(q.lp);
      return q.stat === 'Ok' && Number.isFinite(lp) && lp > 0 ? lp : null;
    } catch {
      return null;
    }
  }

  async getOpenPositions(accountSlot: AccountSlot): Promise<BrokerPositionSnapshot[]> {
    const s = this.sessions.get(accountSlot)!;
    if (!s.connected || !s.sessionToken || !s.clientId) return [];
    let rows: Array<{
      tsym?: string;
      token?: string;
      netqty?: string;
      netavgprc?: string;
      daybuyavgprc?: string;
      daysellavgprc?: string;
    }>;
    try {
      rows = await this.postNoren(
        'PositionBook',
        { uid: s.clientId, actid: s.accountId || s.clientId },
        s.sessionToken
      );
    } catch (err) {
      // Zebu MYNT returns HTTP 400 "no data" when PositionBook is empty
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }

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
    let rows: Array<{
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
    }>;
    try {
      rows = await this.postNoren('OrderBook', { uid: s.clientId }, s.sessionToken);
    } catch (err) {
      // Zebu MYNT returns HTTP 400 "no data" when OrderBook is empty
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }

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
    let rows: Array<{
      norenordno?: string;
      tsym?: string;
      trantype?: string;
      flqty?: string;
      flprc?: string;
      fltm?: string;
    }>;
    try {
      rows = await this.postNoren(
        'TradeBook',
        { uid: s.clientId, actid: s.accountId || s.clientId },
        s.sessionToken
      );
    } catch (err) {
      if (err instanceof Error && /no data/i.test(err.message)) return [];
      throw err;
    }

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

  getLiveLotSizes(): {
    niftyLotSize: number | null;
    sensexLotSize: number | null;
    niftyTickSize: number | null;
    sensexTickSize: number | null;
    niftyNextExpiry: string | null;
    sensexNextExpiry: string | null;
    source: string;
  } {
    const nifty = this.instrumentMasterCache
      .filter((r) => r.index === 'NIFTY')
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate))[0];
    const sensex = this.instrumentMasterCache
      .filter((r) => r.index === 'SENSEX')
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate))[0];

    return {
      niftyLotSize: nifty?.lotSize ?? null,
      sensexLotSize: sensex?.lotSize ?? null,
      niftyTickSize: nifty?.tickSize ?? null,
      sensexTickSize: sensex?.tickSize ?? null,
      niftyNextExpiry: nifty?.expiryDate ?? null,
      sensexNextExpiry: sensex?.expiryDate ?? null,
      source: nifty || sensex ? 'ZEBU_LIVE_MASTER' : 'AWAITING_BROKER_SYNC',
    };
  }

  /**
   * Fetches live official lot size, tick size, and upcoming expiries for both
   * NIFTY (NFO) and SENSEX (BFO) directly from Zebu MYNT SearchScrip.
   */
  async syncLiveInstrumentMaster(): Promise<InstrumentMasterRecord[]> {
    const creds = this.getPrimaryActiveCredentials();
    if (!creds) return this.instrumentMasterCache;

    const months: Record<string, string> = {
      JAN: '01',
      FEB: '02',
      MAR: '03',
      APR: '04',
      MAY: '05',
      JUN: '06',
      JUL: '07',
      AUG: '08',
      SEP: '09',
      OCT: '10',
      NOV: '11',
      DEC: '12',
    };

    const parseExpiryDate = (v: Record<string, unknown>): string | null => {
      const exd = typeof v.exd === 'string' ? v.exd.trim().toUpperCase() : '';
      // Format: DD-MMM-YYYY (e.g. 24-DEC-2026)
      const m1 = /^(\d{1,2})-([A-Z]{3})-(\d{4})$/.exec(exd);
      if (m1 && months[m1[2]]) {
        return `${m1[3]}-${months[m1[2]]}-${m1[1].padStart(2, '0')}`;
      }
      // Fallback from tsym: e.g. NIFTY29DEC26C25000 or SENSEX26D2484000CE
      const tsym = typeof v.tsym === 'string' ? v.tsym.trim().toUpperCase() : '';
      const m2 = /(\d{2})([A-Z]{3})(\d{2})/.exec(tsym);
      if (m2 && months[m2[2]]) {
        return `20${m2[3]}-${months[m2[2]]}-${m2[1]}`;
      }
      // Fallback from dname: e.g. "SENSEX 24 DEC 84500 CE"
      const dname = typeof v.dname === 'string' ? v.dname.trim().toUpperCase() : '';
      const m3 = /\b(\d{1,2})\s+([A-Z]{3})\b/.exec(dname);
      if (m3 && months[m3[2]]) {
        const nowYear = new Date().getUTCFullYear();
        return `${nowYear}-${months[m3[2]]}-${m3[1].padStart(2, '0')}`;
      }
      return null;
    };

    const fetchForIndex = async (
      index: ZeroHeroIndex,
      exchange: 'NFO' | 'BFO',
      strikeInterval: number
    ): Promise<InstrumentMasterRecord[]> => {
      const expectedSymname = index === 'SENSEX' ? 'BSXOPT' : 'NIFTY';
      const searchQueries =
        index === 'SENSEX'
          ? ['SENSEX 80000 CE', 'SENSEX 85000 CE', 'SENSEX 75000 CE']
          : ['NIFTY 25000 CE', 'NIFTY 24000 CE', 'NIFTY 26000 CE'];

      const byExpiry = new Map<string, InstrumentMasterRecord>();

      for (const stext of searchQueries) {
        try {
          const raw = await this.postNoren<{ stat?: string; values?: Array<Record<string, unknown>> }>(
            'SearchScrip',
            { uid: creds.uid, exch: exchange, stext },
            creds.susertoken
          );
          const values = Array.isArray(raw?.values) ? raw.values : [];

          for (const v of values) {
            const symname = String(v.symname ?? '').toUpperCase();
            if (symname !== expectedSymname) continue;
            if (v.optt !== 'CE' && v.optt !== 'PE') continue;

            const ls = Number(v.ls ?? 0);
            const ti = Number(v.ti ?? 0.05);
            if (!Number.isFinite(ls) || ls <= 0) continue;

            const expiryDate = parseExpiryDate(v);
            if (!expiryDate) continue;

            if (!byExpiry.has(expiryDate)) {
              byExpiry.set(expiryDate, {
                index,
                exchange,
                expiryDate,
                lotSize: ls,
                tickSize: ti > 0 ? ti : 0.05,
                strikeInterval,
                source: 'ZEBU_SEARCH_SCRIP',
              });
            }
          }
          if (byExpiry.size > 0) break;
        } catch {
          // Try next strike query
        }
      }

      return Array.from(byExpiry.values()).sort((a, b) =>
        a.expiryDate.localeCompare(b.expiryDate)
      );
    };

    const [niftyRecs, sensexRecs] = await Promise.all([
      fetchForIndex('NIFTY', 'NFO', 50),
      fetchForIndex('SENSEX', 'BFO', 100),
    ]);

    const merged = [...niftyRecs, ...sensexRecs];
    if (merged.length > 0) {
      this.instrumentMasterCache = merged;
    }
    return this.instrumentMasterCache;
  }

  async getUpcomingExpiries(index: ZeroHeroIndex): Promise<InstrumentMasterRecord[]> {
    return this.instrumentMasterCache.filter((r) => r.index === index);
  }
}
