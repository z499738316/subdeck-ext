/* 凭据加密、随机 ID 与脱敏工具（仅使用 Node 标准库 node:crypto）。 */
import crypto from 'node:crypto';

const KEY_LENGTH = 32;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomId(prefix = 'p_') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

export function randomSubId(length = 16) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function deriveKey(passphrase, saltHex) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('credential key missing');
  }
  const salt = Buffer.from(String(saltHex), 'hex');
  if (salt.length < 16) throw new Error('invalid salt');
  return crypto.scryptSync(passphrase, salt, KEY_LENGTH, SCRYPT_PARAMS);
}

/** AES-256-GCM 加密任意 JSON 值；返回可安全存入 KV 的明文对象（只含密文与参数）。 */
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

/** 生成 Xray Reality 的 X25519 密钥对（raw base64url，无填充）。 */
export function generateRealityKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  if (!pub.x || !priv.d) throw new Error('keypair export failed');
  return { publicKey: String(pub.x), privateKey: String(priv.d) };
}

export function maskSecret(value, visible = 2) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= visible * 2) return '*'.repeat(text.length);
  return `${text.slice(0, visible)}${'*'.repeat(Math.max(4, text.length - visible * 2))}${text.slice(-visible)}`;
}

export function maskEmail(value) {
  const text = String(value || '');
  const at = text.indexOf('@');
  if (at <= 0) {
    if (text.length <= 2) return '*'.repeat(text.length);
    return `${text[0]}***${text.slice(-1)}`;
  }
  const name = text.slice(0, at);
  const domain = text.slice(at + 1);
  const shown = name.length <= 2 ? name[0] || '*' : `${name[0]}***${name.slice(-1)}`;
  return `${shown}@${domain}`;
}
