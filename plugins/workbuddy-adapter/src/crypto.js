/* 凭据加密、API Key 生成与稳定设备指纹（仅 Node 标准库）。 */
import crypto from 'node:crypto';

const KEY_LENGTH = 32;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomId(prefix = 'acc_') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

export function randomLoginId() {
  return crypto.randomBytes(24).toString('base64url');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function md5Hex(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex');
}

export function deriveKey(passphrase, saltHex) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('credential key missing');
  }
  const salt = Buffer.from(String(saltHex), 'hex');
  if (salt.length < 16) throw new Error('invalid salt');
  return crypto.scryptSync(passphrase, salt, KEY_LENGTH, SCRYPT_PARAMS);
}

export function encryptJson(key, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
  };
}

export function decryptJson(key, sealed) {
  if (!sealed || typeof sealed !== 'object' || sealed.v !== 1) {
    throw new Error('invalid sealed payload');
  }
  const iv = Buffer.from(String(sealed.iv || ''), 'base64');
  const tag = Buffer.from(String(sealed.tag || ''), 'base64');
  const data = Buffer.from(String(sealed.data || ''), 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid sealed payload');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

export function generateApiKey() {
  return `wbk_${crypto.randomBytes(32).toString('hex')}`;
}

export function keyPrefix(key) {
  return String(key).slice(0, 12);
}

export function maskApiKey(prefix) {
  const value = String(prefix || '');
  return value ? `${value}…` : '—';
}

/** 由 uid + 固定盐派生稳定设备标识（与开源实现口径一致：md5("<salt>:<uid>")）。 */
export function deriveDeviceId(uid, salt) {
  const value = md5Hex(`${salt}:${uid || 'anonymous'}`);
  return value.slice(0, 36);
}

export function deviceFingerprintHeaders(uid, nowMs = Date.now()) {
  const id = uid || '';
  const requestPrefix = deriveDeviceId(id, 'req');
  const suffix = String(nowMs * 1000 % 1_000_000).padStart(6, '0');
  return {
    'x-machine-id': deriveDeviceId(id, 'machine'),
    'x-session-id': deriveDeviceId(id, 'session'),
    'x-request-id': `${requestPrefix}-${suffix}`,
  };
}

export function safeCompareHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
