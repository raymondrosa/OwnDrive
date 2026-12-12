// Criptografia: llave maestra, cifrado en reposo, hashing de contrasenas, TOTP y tokens firmados.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes,
  scryptSync, timingSafeEqual
} from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = 8;
const RECORD_OVERHEAD = HEADER_LEN + IV_LEN + TAG_LEN; // 36

let masterKey = null;
let kek = null;
let metaKey = null;
let auditKey = null;
let tokenKey = null;

function hkdf(ikm, salt, info) {
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(salt, 'utf8'), Buffer.from(info, 'utf8'), KEY_LEN));
}

export function initKeys(masterKeyPath) {
  let created = false;
  if (existsSync(masterKeyPath)) {
    const raw = readFileSync(masterKeyPath);
    if (raw.length !== KEY_LEN) {
      throw new Error(`Llave maestra corrupta en ${masterKeyPath} (${raw.length} bytes, se esperaban ${KEY_LEN})`);
    }
    masterKey = Buffer.from(raw);
  } else {
    masterKey = randomBytes(KEY_LEN);
    mkdirSync(path.dirname(masterKeyPath), { recursive: true });
    writeFileSync(masterKeyPath, masterKey, { mode: 0o600 });
    try { chmodSync(masterKeyPath, 0o600); } catch { /* Windows */ }
    created = true;
  }
  kek = hkdf(masterKey, 'np-kek-v1', 'dek-wrap');
  metaKey = hkdf(masterKey, 'np-meta-v1', 'names');
  auditKey = hkdf(masterKey, 'np-audit-v1', 'audit-chain');
  tokenKey = hkdf(masterKey, 'np-token-v1', 'tokens');
  return { created };
}

function requireKeys() {
  if (!masterKey) throw new Error('crypto.initKeys() no fue llamado');
}

export function keyCheck() {
  requireKeys();
  return createHmac('sha256', masterKey).update('np-keycheck-v1').digest('hex');
}

function subkey(purpose) {
  return createHmac('sha256', masterKey).update(`np-purpose|${purpose}`).digest();
}

function seal(key, plaintext, aad) {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function openSealed(key, b64, aad) {
  const raw = Buffer.from(String(b64), 'base64');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Dato cifrado invalido');
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = raw.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function encryptMeta(plainStr, aad = 'np-meta-v1') {
  requireKeys();
  return seal(metaKey, Buffer.from(String(plainStr), 'utf8'), aad);
}

export function decryptMeta(b64, aad = 'np-meta-v1') {
  requireKeys();
  return openSealed(metaKey, b64, aad).toString('utf8');
}

export function hashName(name) {
  requireKeys();
  const normalized = String(name).normalize('NFC').toLowerCase();
  return createHmac('sha256', metaKey).update('name:' + normalized).digest('hex');
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || N < 1024 || N > 1 << 20) return false;
  if (!Number.isInteger(r) || r < 1 || r > 32) return false;
  if (!Number.isInteger(p) || p < 1 || p > 8) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[4], 'base64');
    expected = Buffer.from(parts[5], 'base64');
  } catch {
    return false;
  }
  if (expected.length !== KEY_LEN) return false;
  let actual;
  try {
    actual = scryptSync(String(password), salt, KEY_LEN, { N, r, p, maxmem: SCRYPT_MAXMEM });
  } catch {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function generateDek() {
  return randomBytes(KEY_LEN);
}

export function wrapDek(dek) {
  requireKeys();
  return seal(kek, Buffer.from(dek), 'np-dek-v1');
}

export function unwrapDek(wrapped) {
  requireKeys();
  const dek = openSealed(kek, wrapped, 'np-dek-v1');
  if (dek.length !== KEY_LEN) throw new Error('DEK invalida');
  return dek;
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function randomToken(nBytes = 32) {
  return randomBytes(nBytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hmacHex(purpose, data) {
  requireKeys();
  return createHmac('sha256', subkey(purpose)).update(String(data)).digest('hex');
}

export function recoveryHash(code) {
  const normalized = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return hmacHex('np-recovery-v1', normalized);
}

export function signToken(payload, purpose, ttlSec) {
  requireKeys();
  const ttl = Number.isFinite(Number(ttlSec)) ? Math.trunc(Number(ttlSec)) : 3600;
  const body = Buffer.from(JSON.stringify({
    d: payload,
    exp: Math.floor(Date.now() / 1000) + ttl,
    n: randomToken(8)
  }), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = hmacHex(`np-token|${purpose}`, body);
  return `${body}.${sig}`;
}

export function verifyToken(token, purpose) {
  if (typeof token !== 'string') return null;
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return null;
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = hmacHex(`np-token|${purpose}`, body);
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  let parsed;
  try {
    const json = Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) return null;
  return parsed.d || null;
}

// ---------- TOTP (RFC 6238) ----------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret() {
  return base32Encode(randomBytes(20));
}

function hotp(key, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(buf).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(code % 1000000).padStart(6, '0');
}

export function totpCode(secret, ts = Date.now()) {
  return hotp(base32Decode(secret), Math.floor(ts / 30000));
}

export function totpStep(ts = Date.now()) {
  return Math.floor(ts / 30000);
}

// Devuelve el paso que coincidio (numero) o null. El paso permite anti-replay.
export function verifyTotp(secret, code, window = 1) {
  if (!secret || typeof code !== 'string') return null;
  const clean = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const key = base32Decode(secret);
  const step = totpStep();
  for (let delta = -window; delta <= window; delta++) {
    const candidate = hotp(key, step + delta);
    if (candidate.length === clean.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(clean))) {
      return step + delta;
    }
  }
  return null;
}

export function otpauthUrl(secret, account, issuer = 'OwnDrive') {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ---------- Cifrado de contenido por trozos (AES-256-GCM) ----------
function frameAad(uid, version, index, totalChunks) {
  return `np-file-v1|${uid}|${version}|${index}|${totalChunks}`;
}

function frameHeader(ctLen, ptLen) {
  const h = Buffer.alloc(HEADER_LEN);
  h.writeUInt32BE(ctLen, 0);
  h.writeUInt32BE(ptLen, 4);
  return h;
}

export function createEncryptTransform({ dek, uid, version, totalChunks, chunkSize }) {
  if (!Buffer.isBuffer(dek) || dek.length !== KEY_LEN) throw new Error('DEK invalida');
  if (!Number.isInteger(totalChunks) || totalChunks < 1) throw new Error('totalChunks invalido');
  let pending = Buffer.alloc(0);
  let index = 0;
  const sha = createHash('sha256');

  const transform = new Transform({
    transform(chunk, _enc, cb) {
      try {
        sha.update(chunk);
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        while (pending.length >= chunkSize && index < totalChunks - 1) {
          const piece = pending.subarray(0, chunkSize);
          pending = pending.subarray(chunkSize);
          this.push(sealFrame(piece, index++));
        }
        cb();
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        if (index !== totalChunks - 1) throw new Error('Numero de trozos inconsistente');
        if (pending.length > chunkSize) throw new Error('Trozo final demasiado grande');
        this.push(sealFrame(pending, index++));
        if (index !== totalChunks) throw new Error('Numero de trozos inconsistente');
        transform.sha256Hex = sha.digest('hex');
        cb();
      } catch (err) {
        cb(err);
      }
    }
  });

  function sealFrame(piece, i) {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(Buffer.from(frameAad(uid, version, i, totalChunks), 'utf8'));
    const ct = Buffer.concat([cipher.update(piece), cipher.final()]);
    return Buffer.concat([frameHeader(ct.length, piece.length), iv, ct, cipher.getAuthTag()]);
  }

  return transform;
}

export function createDecryptTransform({ dek, uid, version, totalChunks, chunkSize }) {
  if (!Buffer.isBuffer(dek) || dek.length !== KEY_LEN) throw new Error('DEK invalida');
  let pending = Buffer.alloc(0);
  let index = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        while (pending.length >= RECORD_OVERHEAD) {
          const ctLen = pending.readUInt32BE(0);
          const ptLen = pending.readUInt32BE(4);
          if (ctLen !== ptLen || ctLen > chunkSize) throw new Error('Registro cifrado corrupto');
          const total = RECORD_OVERHEAD + ctLen;
          if (pending.length < total) break;
          const record = pending.subarray(0, total);
          pending = pending.subarray(total);
          this.push(openFrame(record, index++, ctLen));
        }
        cb();
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        if (pending.length !== 0) throw new Error('Archivo cifrado truncado');
        if (index !== totalChunks) throw new Error('Faltan trozos en el archivo cifrado');
        cb();
      } catch (err) {
        cb(err);
      }
    }
  });

  function openFrame(record, i, ctLen) {
    const iv = record.subarray(HEADER_LEN, HEADER_LEN + IV_LEN);
    const tag = record.subarray(HEADER_LEN + IV_LEN + ctLen, HEADER_LEN + IV_LEN + ctLen + TAG_LEN);
    const ct = record.subarray(HEADER_LEN + IV_LEN, HEADER_LEN + IV_LEN + ctLen);
    const decipher = createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAAD(Buffer.from(frameAad(uid, version, i, totalChunks), 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

// Lectura de un rango de bytes (texto claro) sin descifrar el archivo completo.
export function decryptRangeToBuffer(blobPath, { dek, uid, version, totalChunks, chunkSize, start, end }) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) throw new Error('Rango invalido');
  const recordSize = RECORD_OVERHEAD + chunkSize;
  const first = Math.floor(start / chunkSize);
  const last = Math.min(totalChunks - 1, Math.floor(end / chunkSize));
  const fd = openSync(blobPath, 'r');
  try {
    const parts = [];
    for (let i = first; i <= last; i++) {
      const offset = i * recordSize;
      const header = Buffer.alloc(HEADER_LEN);
      readSync(fd, header, 0, HEADER_LEN, offset);
      const ctLen = header.readUInt32BE(0);
      const ptLen = header.readUInt32BE(4);
      if (ctLen !== ptLen || ctLen > chunkSize) throw new Error('Registro cifrado corrupto');
      const rest = Buffer.alloc(IV_LEN + ctLen + TAG_LEN);
      readSync(fd, rest, 0, rest.length, offset + HEADER_LEN);
      const iv = rest.subarray(0, IV_LEN);
      const ct = rest.subarray(IV_LEN, IV_LEN + ctLen);
      const tag = rest.subarray(IV_LEN + ctLen);
      const decipher = createDecipheriv('aes-256-gcm', dek, iv);
      decipher.setAAD(Buffer.from(frameAad(uid, version, i, totalChunks), 'utf8'));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      const from = i === first ? start - first * chunkSize : 0;
      const to = i === last ? end - last * chunkSize + 1 : plain.length;
      parts.push(plain.subarray(Math.max(0, from), Math.min(plain.length, to)));
    }
    return Buffer.concat(parts);
  } finally {
    closeSync(fd);
  }
}

export function recordOverhead() {
  return RECORD_OVERHEAD;
}
