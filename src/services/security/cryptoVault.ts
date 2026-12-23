import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const VERSION_PREFIX = 'v1';

/**
 * Symmetric AES-256-GCM encryption vault for Zebu MYNT credentials & session bundles.
 * Key is loaded strictly from environment variable (`CREDENTIAL_ENCRYPTION_KEY`)
 * and never hardcoded in source code or git.
 */
export class CryptoVault {
  private readonly key: Buffer;

  constructor(rawKey?: string) {
    const source = (rawKey ?? process.env.CREDENTIAL_ENCRYPTION_KEY ?? '').trim();
    if (!source) {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_KEY is required for encrypted Zebu credential storage.'
      );
    }
    // Derive exact 32-byte key deterministically (supports 64-char hex or arbitrary high-entropy secret)
    if (/^[0-9a-fA-F]{64}$/.test(source)) {
      this.key = Buffer.from(source, 'hex');
    } else {
      this.key = crypto.createHash('sha256').update(source).digest();
    }
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${VERSION_PREFIX}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(ciphertext: string): string {
    const parts = ciphertext.split(':');
    if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
      throw new Error('Invalid encrypted payload format.');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const authTag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');

    const decipher = crypto.createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString('utf8');
  }
}

/**
 * Computes the next 06:00:00 AM IST timestamp normalized to UTC ISO string.
 * - IST is fixed UTC+05:30, so 06:00:00 IST == 00:30:00 UTC on the same IST calendar date.
 * - If current IST time is strictly before 06:00:00, expires today at 06:00:00 IST.
 * - If current IST time is >= 06:00:00, expires tomorrow at 06:00:00 IST.
 */
export function computeNext6amISTExpiryUtc(now: Date = new Date()): Date {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();
  const h = istNow.getUTCHours();

  // Target 06:00:00 IST in "IST-shifted UTC clock"
  const targetIst = new Date(Date.UTC(y, m, d, 6, 0, 0, 0));
  if (h >= 6) {
    targetIst.setUTCDate(targetIst.getUTCDate() + 1);
  }
  return new Date(targetIst.getTime() - istOffsetMs);
}
