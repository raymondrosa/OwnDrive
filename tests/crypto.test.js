// Pruebas del nucleo criptografico: llaves, hashing, cifrado en reposo, TOTP y tokens.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import * as crypto from '../server/crypto.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'np-crypto-'));
const masterPath = path.join(dir, 'master.key');

test('initKeys crea y recarga la llave maestra de forma estable', () => {
  const first = crypto.initKeys(masterPath);
  assert.equal(first.created, true);
  const check1 = crypto.keyCheck();
  const second = crypto.initKeys(masterPath);
  assert.equal(second.created, false);
  assert.equal(crypto.keyCheck(), check1);
  assert.match(check1, /^[0-9a-f]{64}$/);
});

test('contrasenas: scrypt verifica correctamente y rechaza variantes', () => {
  const stored = crypto.hashPassword('Correcta-horse-2026');
  assert.match(stored, /^scrypt\$32768\$8\$1\$/);
  assert.equal(crypto.verifyPassword('Correcta-horse-2026', stored), true);
  assert.equal(crypto.verifyPassword('correcta-horse-2026', stored), false);
  assert.equal(crypto.verifyPassword('', stored), false);
  assert.equal(crypto.verifyPassword('x', 'formato-invalido'), false);
  const again = crypto.hashPassword('Correcta-horse-2026');
  assert.notEqual(again, stored, 'dos hashes de la misma contrasena deben diferir (salt aleatoria)');
});

test('metadatos: cifrado AES-256-GCM con AAD y deteccion de manipulacion', () => {
  const cifrado = crypto.encryptMeta('documento confidencial.pdf');
  assert.notEqual(cifrado, 'documento confidencial.pdf');
  assert.equal(crypto.decryptMeta(cifrado), 'documento confidencial.pdf');
  assert.throws(() => crypto.decryptMeta(cifrado, 'otro-aad'));
  const raw = Buffer.from(cifrado, 'base64');
  raw[raw.length - 1] ^= 0xff;
  assert.throws(() => crypto.decryptMeta(raw.toString('base64')));
});

test('hashName es determinista e insensible a mayusculas', () => {
  const a = crypto.hashName('Informe Final.PDF');
  const b = crypto.hashName('informe final.pdf');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, crypto.hashName('informe final 2.pdf'));
});

test('DEK: envoltura y desenvuelta con la KEK', () => {
  const dek = crypto.generateDek();
  const wrapped = crypto.wrapDek(dek);
  assert.notDeepEqual(crypto.unwrapDek(wrapped), undefined);
  assert.deepEqual(crypto.unwrapDek(wrapped), dek);
  assert.throws(() => crypto.unwrapDek(wrapped.slice(0, 10)));
});

test('TOTP: codigo valido, rechazo de codigo erroneo y paso anti-replay', () => {
  const secret = crypto.generateTotpSecret();
  const code = crypto.totpCode(secret);
  assert.match(code, /^\d{6}$/);
  const step = crypto.verifyTotp(secret, code);
  assert.equal(typeof step, 'number');
  assert.equal(crypto.verifyTotp(secret, '000000'), null);
  assert.equal(crypto.verifyTotp(secret, 'abcdef'), null);
  assert.match(crypto.otpauthUrl(secret, 'usuario'), /^otpauth:\/\/totp\//);
  assert.match(crypto.otpauthUrl(secret, 'usuario'), /secret=[A-Z2-7]+/);
});

test('tokens firmados: validos, caducados y manipulados', () => {
  const token = crypto.signToken({ sid: 7 }, 'share-access', 60);
  assert.deepEqual(crypto.verifyToken(token, 'share-access'), { sid: 7 });
  assert.equal(crypto.verifyToken(token, 'otro-proposito'), null);
  assert.equal(crypto.verifyToken(token + 'x', 'share-access'), null);
  assert.equal(crypto.verifyToken(crypto.signToken({ sid: 7 }, 'share-access', -5), 'share-access'), null);
});

test('cifrado por trozos: ida y vuelta con 2,5 trozos y sha256 del texto claro', async () => {
  const chunkSize = 1024;
  const totalChunks = 3;
  const plain = Buffer.alloc(chunkSize * 2 + 100, 7);
  const dek = crypto.generateDek();
  const blob = await encrypt(plain, { dek, uid: 'uid-1', version: 1, totalChunks, chunkSize });
  assert.equal(blob.length, 36 * totalChunks + plain.length);
  const decrypted = await decrypt(blob, { dek, uid: 'uid-1', version: 1, totalChunks, chunkSize });
  assert.deepEqual(decrypted, plain);
  assert.equal(blob.includes(plain.subarray(0, 32)), false, 'el blob no debe contener texto claro');
});

test('cifrado por trozos: detecta manipulacion, truncado y reordenamiento', async () => {
  const chunkSize = 1024;
  const totalChunks = 3;
  const plain = Buffer.alloc(chunkSize * 2 + 100, 3);
  const dek = crypto.generateDek();
  const opts = { dek, uid: 'uid-2', version: 4, totalChunks, chunkSize };
  const blob = await encrypt(plain, opts);

  const manipulated = Buffer.from(blob);
  manipulated[100] ^= 0xff;
  await assert.rejects(() => decrypt(manipulated, opts));

  await assert.rejects(() => decrypt(blob.subarray(0, blob.length - 1), opts));

  const reordered = Buffer.concat([
    blob.subarray(36 + chunkSize, 2 * (36 + chunkSize)),
    blob.subarray(0, 36 + chunkSize),
    blob.subarray(2 * (36 + chunkSize))
  ]);
  await assert.rejects(() => decrypt(reordered, opts));

  await assert.rejects(() => decrypt(blob, { ...opts, version: 5 }), 'cambiar la version debe romper el AAD');
});

test('cifrado por trozos: archivo vacio (un trozo de 0 bytes)', async () => {
  const opts = { dek: crypto.generateDek(), uid: 'uid-3', version: 1, totalChunks: 1, chunkSize: 1024 };
  const blob = await encrypt(Buffer.alloc(0), opts);
  assert.equal(blob.length, 36);
  assert.deepEqual(await decrypt(blob, opts), Buffer.alloc(0));
});

test('decryptRangeToBuffer devuelve exactamente el rango pedido', async () => {
  const chunkSize = 512;
  const plain = Buffer.alloc(2000);
  for (let i = 0; i < plain.length; i++) plain[i] = i % 251;
  const totalChunks = Math.ceil(plain.length / chunkSize);
  const opts = { dek: crypto.generateDek(), uid: 'uid-4', version: 2, totalChunks, chunkSize };
  const blob = await encrypt(plain, opts);
  const blobPath = path.join(dir, 'blob.bin');
  writeFileSync(blobPath, blob);

  const cases = [
    [0, 10], [511, 513], [512, 512], [100, 1500], [1999, 1999], [0, plain.length - 1]
  ];
  for (const [start, end] of cases) {
    const slice = crypto.decryptRangeToBuffer(blobPath, { ...opts, start, end });
    assert.deepEqual(slice, plain.subarray(start, end + 1), `rango ${start}-${end}`);
  }
});

test('base32 ida y vuelta', () => {
  const buf = Buffer.from('NubePrivada2026!');
  assert.deepEqual(crypto.base32Decode(crypto.base32Encode(buf)), buf);
});

async function encrypt(plain, opts) {
  const chunks = [];
  const sink = new Writable({
    write(c, _e, cb) { chunks.push(c); cb(); }
  });
  const transform = crypto.createEncryptTransform(opts);
  await pipeline(Readable.from([plain]), transform, sink);
  assert.equal(transform.sha256Hex, crypto.sha256Hex(plain));
  return Buffer.concat(chunks);
}

async function decrypt(blob, opts) {
  const chunks = [];
  const sink = new Writable({
    write(c, _e, cb) { chunks.push(c); cb(); }
  });
  await pipeline(Readable.from([blob]), crypto.createDecryptTransform(opts), sink);
  return Buffer.concat(chunks);
}

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
