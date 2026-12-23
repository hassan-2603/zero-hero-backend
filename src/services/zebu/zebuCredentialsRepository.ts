import type { Pool } from 'pg';
import type { AccountSlot } from '../strategies/zeroHero/zeroHeroTypes.js';

export interface StoredZebuAccountRecord {
  accountSlot: AccountSlot;
  clientId: string | null;
  vendorCode: string | null;
  imei: string;
  encryptedPassword: string | null;
  encryptedApiKey: string | null;
  encryptedTotpSecret: string | null;
  encryptedSessionBundle: string | null;
  sessionExpiresAt: string | null; // ISO UTC
  availableMargin: number;
  cash: number;
  payin: number;
  collateral: number;
  marginUsed: number;
  lastVerifiedAt: string | null;
  lastLoginError: string | null;
}

export interface IZebuCredentialsRepository {
  get(slot: AccountSlot): Promise<StoredZebuAccountRecord | null>;
  getAll(): Promise<StoredZebuAccountRecord[]>;
  saveCredentials(params: {
    accountSlot: AccountSlot;
    clientId: string;
    vendorCode: string;
    imei: string;
    encryptedPassword: string;
    encryptedApiKey: string;
    encryptedTotpSecret: string;
  }): Promise<void>;
  saveSession(params: {
    accountSlot: AccountSlot;
    clientId: string;
    encryptedSessionBundle: string;
    sessionExpiresAt: string;
    lastVerifiedAt: string;
  }): Promise<void>;
  saveMargins(params: {
    accountSlot: AccountSlot;
    availableMargin: number;
    cash: number;
    payin: number;
    collateral: number;
    marginUsed: number;
    lastVerifiedAt: string;
  }): Promise<void>;
  recordLoginError(slot: AccountSlot, errorMessage: string | null): Promise<void>;
  /** Clears ONLY active session token & expiry — keeps encrypted saved credentials intact. */
  clearSessionOnly(slot: AccountSlot): Promise<void>;
  /** Explicit credential deletion if requested by operator. */
  deleteCredentials(slot: AccountSlot): Promise<void>;
}

export class InMemoryZebuCredentialsRepository implements IZebuCredentialsRepository {
  private readonly store = new Map<AccountSlot, StoredZebuAccountRecord>();

  private ensure(slot: AccountSlot): StoredZebuAccountRecord {
    const existing = this.store.get(slot);
    if (existing) return existing;
    const fresh: StoredZebuAccountRecord = {
      accountSlot: slot,
      clientId: null,
      vendorCode: null,
      imei: 'zero-hero-terminal',
      encryptedPassword: null,
      encryptedApiKey: null,
      encryptedTotpSecret: null,
      encryptedSessionBundle: null,
      sessionExpiresAt: null,
      availableMargin: 0,
      cash: 0,
      payin: 0,
      collateral: 0,
      marginUsed: 0,
      lastVerifiedAt: null,
      lastLoginError: null,
    };
    this.store.set(slot, fresh);
    return fresh;
  }

  async get(slot: AccountSlot): Promise<StoredZebuAccountRecord | null> {
    const rec = this.store.get(slot);
    return rec ? { ...rec } : null;
  }

  async getAll(): Promise<StoredZebuAccountRecord[]> {
    return Array.from(this.store.values()).map((r) => ({ ...r }));
  }

  async saveCredentials(params: {
    accountSlot: AccountSlot;
    clientId: string;
    vendorCode: string;
    imei: string;
    encryptedPassword: string;
    encryptedApiKey: string;
    encryptedTotpSecret: string;
  }): Promise<void> {
    const rec = this.ensure(params.accountSlot);
    rec.clientId = params.clientId;
    rec.vendorCode = params.vendorCode;
    rec.imei = params.imei;
    rec.encryptedPassword = params.encryptedPassword;
    rec.encryptedApiKey = params.encryptedApiKey;
    rec.encryptedTotpSecret = params.encryptedTotpSecret;
  }

  async saveSession(params: {
    accountSlot: AccountSlot;
    clientId: string;
    encryptedSessionBundle: string;
    sessionExpiresAt: string;
    lastVerifiedAt: string;
  }): Promise<void> {
    const rec = this.ensure(params.accountSlot);
    rec.clientId = params.clientId;
    rec.encryptedSessionBundle = params.encryptedSessionBundle;
    rec.sessionExpiresAt = params.sessionExpiresAt;
    rec.lastVerifiedAt = params.lastVerifiedAt;
    rec.lastLoginError = null;
  }

  async saveMargins(params: {
    accountSlot: AccountSlot;
    availableMargin: number;
    cash: number;
    payin: number;
    collateral: number;
    marginUsed: number;
    lastVerifiedAt: string;
  }): Promise<void> {
    const rec = this.ensure(params.accountSlot);
    rec.availableMargin = params.availableMargin;
    rec.cash = params.cash;
    rec.payin = params.payin;
    rec.collateral = params.collateral;
    rec.marginUsed = params.marginUsed;
    rec.lastVerifiedAt = params.lastVerifiedAt;
  }

  async recordLoginError(slot: AccountSlot, errorMessage: string | null): Promise<void> {
    const rec = this.ensure(slot);
    rec.lastLoginError = errorMessage;
  }

  async clearSessionOnly(slot: AccountSlot): Promise<void> {
    const rec = this.store.get(slot);
    if (!rec) return;
    rec.encryptedSessionBundle = null;
    rec.sessionExpiresAt = null;
  }

  async deleteCredentials(slot: AccountSlot): Promise<void> {
    this.store.delete(slot);
  }
}

export class PgZebuCredentialsRepository implements IZebuCredentialsRepository {
  constructor(private readonly pool: Pool) {}

  private mapRow(r: Record<string, unknown>): StoredZebuAccountRecord {
    return {
      accountSlot: Number(r.account_slot) as AccountSlot,
      clientId: (r.client_id as string | null) ?? null,
      vendorCode: (r.vendor_code as string | null) ?? null,
      imei: String(r.imei || 'zero-hero-terminal'),
      encryptedPassword: (r.encrypted_password as string | null) ?? null,
      encryptedApiKey: (r.encrypted_api_key as string | null) ?? null,
      encryptedTotpSecret: (r.encrypted_totp_secret as string | null) ?? null,
      encryptedSessionBundle: (r.encrypted_session_bundle as string | null) ?? null,
      sessionExpiresAt: r.session_expires_at
        ? new Date(r.session_expires_at as string).toISOString()
        : null,
      availableMargin: Number(r.available_margin ?? 0),
      cash: Number(r.cash ?? 0),
      payin: Number(r.payin ?? 0),
      collateral: Number(r.collateral ?? 0),
      marginUsed: Number(r.margin_used ?? 0),
      lastVerifiedAt: r.last_verified_at
        ? new Date(r.last_verified_at as string).toISOString()
        : null,
      lastLoginError: (r.last_login_error as string | null) ?? null,
    };
  }

  async get(slot: AccountSlot): Promise<StoredZebuAccountRecord | null> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zebu_account_credentials WHERE account_slot = $1',
      [slot]
    );
    return rows.length > 0 ? this.mapRow(rows[0]) : null;
  }

  async getAll(): Promise<StoredZebuAccountRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM zebu_account_credentials ORDER BY account_slot ASC'
    );
    return rows.map((r) => this.mapRow(r));
  }

  async saveCredentials(params: {
    accountSlot: AccountSlot;
    clientId: string;
    vendorCode: string;
    imei: string;
    encryptedPassword: string;
    encryptedApiKey: string;
    encryptedTotpSecret: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO zebu_account_credentials
        (account_slot, client_id, vendor_code, imei, encrypted_password, encrypted_api_key, encrypted_totp_secret, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (account_slot) DO UPDATE
       SET client_id = EXCLUDED.client_id,
           vendor_code = EXCLUDED.vendor_code,
           imei = EXCLUDED.imei,
           encrypted_password = EXCLUDED.encrypted_password,
           encrypted_api_key = EXCLUDED.encrypted_api_key,
           encrypted_totp_secret = EXCLUDED.encrypted_totp_secret,
           updated_at = NOW()`,
      [
        params.accountSlot,
        params.clientId,
        params.vendorCode,
        params.imei,
        params.encryptedPassword,
        params.encryptedApiKey,
        params.encryptedTotpSecret,
      ]
    );
  }

  async saveSession(params: {
    accountSlot: AccountSlot;
    clientId: string;
    encryptedSessionBundle: string;
    sessionExpiresAt: string;
    lastVerifiedAt: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO zebu_account_credentials
        (account_slot, client_id, encrypted_session_bundle, session_expires_at, last_verified_at, last_login_error, updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NOW())
       ON CONFLICT (account_slot) DO UPDATE
       SET client_id = COALESCE(EXCLUDED.client_id, zebu_account_credentials.client_id),
           encrypted_session_bundle = EXCLUDED.encrypted_session_bundle,
           session_expires_at = EXCLUDED.session_expires_at,
           last_verified_at = EXCLUDED.last_verified_at,
           last_login_error = NULL,
           updated_at = NOW()`,
      [
        params.accountSlot,
        params.clientId,
        params.encryptedSessionBundle,
        params.sessionExpiresAt,
        params.lastVerifiedAt,
      ]
    );
  }

  async saveMargins(params: {
    accountSlot: AccountSlot;
    availableMargin: number;
    cash: number;
    payin: number;
    collateral: number;
    marginUsed: number;
    lastVerifiedAt: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE zebu_account_credentials
       SET available_margin = $2,
           cash = $3,
           payin = $4,
           collateral = $5,
           margin_used = $6,
           last_verified_at = $7,
           updated_at = NOW()
       WHERE account_slot = $1`,
      [
        params.accountSlot,
        params.availableMargin,
        params.cash,
        params.payin,
        params.collateral,
        params.marginUsed,
        params.lastVerifiedAt,
      ]
    );
  }

  async recordLoginError(slot: AccountSlot, errorMessage: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE zebu_account_credentials
       SET last_login_error = $2, updated_at = NOW()
       WHERE account_slot = $1`,
      [slot, errorMessage]
    );
  }

  async clearSessionOnly(slot: AccountSlot): Promise<void> {
    await this.pool.query(
      `UPDATE zebu_account_credentials
       SET encrypted_session_bundle = NULL,
           session_expires_at = NULL,
           updated_at = NOW()
       WHERE account_slot = $1`,
      [slot]
    );
  }

  async deleteCredentials(slot: AccountSlot): Promise<void> {
    await this.pool.query('DELETE FROM zebu_account_credentials WHERE account_slot = $1', [slot]);
  }
}
