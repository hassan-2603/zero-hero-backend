import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeNext6amISTExpiryUtc,
  CryptoVault,
} from '../src/services/security/cryptoVault.js';
import type { AccountSlot } from '../src/services/strategies/zeroHero/zeroHeroTypes.js';
import { ZebuAutoLoginScheduler } from '../src/services/zebu/zebuAutoLoginScheduler.js';
import { ZebuBrokerManager } from '../src/services/zebu/zebuClient.js';
import { InMemoryZebuCredentialsRepository } from '../src/services/zebu/zebuCredentialsRepository.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Zebu MYNT Encrypted Credentials, 06:00 IST Expiry & 08:45 Auto-Login Scheduler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('encrypts credentials at rest with AES-256-GCM and never leaks raw secrets in public DTOs', async () => {
    const vault = new CryptoVault(TEST_KEY);
    const credsRepo = new InMemoryZebuCredentialsRepository();
    const broker = new ZebuBrokerManager({ vault, credsRepo });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/QuickAuth')) {
          return {
            ok: true,
            json: async () => ({
              stat: 'Ok',
              susertoken: 'SUPER_SECRET_SESSION_TOKEN_999',
              actid: 'TESTUSER1',
              exarr: ['NFO', 'BFO'],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            stat: 'Ok',
            cash: '250000',
            payin: '0',
            collateral: '50000',
            marginused: '10000',
          }),
        };
      })
    );

    const status = await broker.connectLegacy(
      {
        accountSlot: 1,
        clientId: 'TESTUSER1',
        vendorCode: 'TESTUSER1',
        password: 'MyUltraSecretPassword!1',
        apiKey: 'MyUltraSecretApiKey12345',
        totpMode: 'SECRET',
        totpSecret: 'JBSWY3DPEHPK3PXP',
      },
      new Date('2026-12-24T08:45:00+05:30')
    );

    // Public DTO must NEVER leak raw secrets or raw session tokens
    const dtoJson = JSON.stringify(status);
    expect(dtoJson).not.toContain('MyUltraSecretPassword!1');
    expect(dtoJson).not.toContain('MyUltraSecretApiKey12345');
    expect(dtoJson).not.toContain('JBSWY3DPEHPK3PXP');
    expect(dtoJson).not.toContain('SUPER_SECRET_SESSION_TOKEN_999');
    expect(status.connected).toBe(true);
    expect(status.hasSavedCredentials).toBe(true);
    expect(status.availableMargin).toBe(290000);

    // Stored DB record must be encrypted ciphertext, not plaintext
    const stored = await credsRepo.get(1);
    expect(stored?.encryptedPassword).toBeTruthy();
    expect(stored?.encryptedPassword).not.toContain('MyUltraSecretPassword!1');
    expect(stored?.encryptedApiKey).not.toContain('MyUltraSecretApiKey12345');
    expect(stored?.encryptedTotpSecret).not.toContain('JBSWY3DPEHPK3PXP');
    expect(stored?.encryptedSessionBundle).not.toContain('SUPER_SECRET_SESSION_TOKEN_999');
    expect(vault.decrypt(stored!.encryptedPassword!)).toBe('MyUltraSecretPassword!1');

    // Manual disconnect clears ONLY session token & expiry — preserves encrypted saved credentials!
    await broker.disconnect(1);
    const afterDisconnect = await credsRepo.get(1);
    expect(afterDisconnect?.encryptedSessionBundle).toBeNull();
    expect(afterDisconnect?.sessionExpiresAt).toBeNull();
    expect(afterDisconnect?.encryptedPassword).toBeTruthy();
    expect(afterDisconnect?.encryptedTotpSecret).toBeTruthy();
  });

  it('computes exact next 06:00:00 AM IST expiry normalized to UTC and restores unexpired sessions on boot without re-calling QuickAuth', async () => {
    // At 01:30 AM IST on Dec 24 -> expires TODAY Dec 24 at 06:00 AM IST (00:30 UTC Dec 24)
    const expBefore6 = computeNext6amISTExpiryUtc(new Date('2026-12-24T01:30:00+05:30'));
    expect(expBefore6.toISOString()).toBe('2026-12-24T00:30:00.000Z');

    // At 08:45 AM IST on Dec 24 -> expires TOMORROW Dec 25 at 06:00 AM IST (00:30 UTC Dec 25)
    const expAfter6 = computeNext6amISTExpiryUtc(new Date('2026-12-24T08:45:00+05:30'));
    expect(expAfter6.toISOString()).toBe('2026-12-25T00:30:00.000Z');

    // Restart recovery test
    const vault = new CryptoVault(TEST_KEY);
    const credsRepo = new InMemoryZebuCredentialsRepository();
    await credsRepo.saveSession({
      accountSlot: 1,
      clientId: 'TESTUSER1',
      encryptedSessionBundle: vault.encrypt(
        JSON.stringify({
          uid: 'TESTUSER1',
          actid: 'TESTUSER1',
          susertoken: 'RESTORED_TOKEN',
          exarr: ['NFO', 'BFO'],
          segmentStatus: 'Verified (QuickAuth)',
        })
      ),
      sessionExpiresAt: expAfter6.toISOString(),
      lastVerifiedAt: '2026-12-24T03:15:00.000Z',
    });

    let quickAuthCalls = 0;
    let limitsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/QuickAuth')) quickAuthCalls += 1;
        if (url.endsWith('/Limits')) limitsCalls += 1;
        return {
          ok: true,
          json: async () => ({ stat: 'Ok', cash: '100000', payin: '0', collateral: '0', marginused: '0' }),
        };
      })
    );

    const restartedBroker = new ZebuBrokerManager({ vault, credsRepo });
    const restored = await restartedBroker.restoreUnexpiredSessionsOnBoot(
      new Date('2026-12-24T10:00:00+05:30')
    );
    expect(restored).toEqual([1]);
    expect(quickAuthCalls).toBe(0); // Restored without re-calling QuickAuth!
    expect(limitsCalls).toBe(1);

    // After 06:00 AM IST next day -> session expires and is NOT restored
    const expiredBroker = new ZebuBrokerManager({ vault, credsRepo });
    const restoredAfterExpiry = await expiredBroker.restoreUnexpiredSessionsOnBoot(
      new Date('2026-12-25T06:01:00+05:30')
    );
    expect(restoredAfterExpiry).toEqual([]);
  });

  it('triggers 08:45 IST auto-login once per slot, retries failed accounts every 5m independently, and syncs margins 08:50–15:25 IST', async () => {
    const loginCalls: Array<{ slot: AccountSlot; hhmm: string }> = [];
    let marginSyncCount = 0;
    let slot2ShouldSucceed = false;

    const scheduler = new ZebuAutoLoginScheduler({
      getSlotsWithSavedCredentials: async () => [1, 2],
      autoLoginSlot: async (slot, now) => {
        const hhmm = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(now);
        loginCalls.push({ slot, hhmm });
        if (slot === 2 && !slot2ShouldSucceed) {
          return { ok: false, error: 'Zebu temporary timeout' };
        }
        return { ok: true };
      },
      refreshMarginsForConnected: async () => {
        marginSyncCount += 1;
      },
    });

    // 08:45 IST (two ticks in same minute -> idempotent, each slot called ONLY ONCE)
    await scheduler.tick(new Date('2026-12-24T08:45:01+05:30'));
    await scheduler.tick(new Date('2026-12-24T08:45:40+05:30'));
    expect(loginCalls).toHaveLength(2); // Slot 1 succeeded, Slot 2 failed independently
    expect(scheduler.isRetryPending('2026-12-24', 1)).toBe(false);
    expect(scheduler.isRetryPending('2026-12-24', 2)).toBe(true);

    // 08:50 IST -> Slot 2 retries (still fails), Slot 1 NOT re-called, margin sync runs once
    await scheduler.tick(new Date('2026-12-24T08:50:05+05:30'));
    expect(loginCalls.filter((c) => c.slot === 1)).toHaveLength(1);
    expect(loginCalls.filter((c) => c.slot === 2)).toHaveLength(2);
    expect(marginSyncCount).toBe(1);

    // 08:55 IST -> Slot 2 succeeds on retry, retry flag cleared
    slot2ShouldSucceed = true;
    await scheduler.tick(new Date('2026-12-24T08:55:02+05:30'));
    expect(scheduler.isRetryPending('2026-12-24', 2)).toBe(false);
    expect(marginSyncCount).toBe(2);

    // 09:00 IST -> neither slot re-called for login, margin sync continues
    await scheduler.tick(new Date('2026-12-24T09:00:02+05:30'));
    expect(loginCalls).toHaveLength(4);
    expect(marginSyncCount).toBe(3);
  });
});
