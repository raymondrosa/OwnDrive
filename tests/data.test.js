// Pruebas del plano de datos: storage, archivos y enlaces compartidos.
// Ejecutar con: <node> --test tests/data.test.js
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';

import * as configMod from '../server/config.js';
import * as crypto from '../server/crypto.js';
import * as dbMod from '../server/db.js';
import * as files from '../server/files.js';
import * as shares from '../server/shares.js';
import * as storage from '../server/storage.js';
import * as util from '../server/util.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'np-datos-'));
const config = configMod.loadConfig({
  dataDir,
  overrides: { tls: { enabled: false } }
});
configMod.ensureDirs(config);
const db = dbMod.openDb(config.paths.dbFile);
crypto.initKeys(config.paths.masterKey);
await storage.initStorage(config);

const now = Date.now();
const inserted = db.prepare(
  `INSERT INTO users (username, display_name, pw_hash, quota_bytes, used_bytes, created_at, updated_at)
   VALUES (?,?,?,?,?,?,?)`
).run('datos', 'Datos', crypto.hashPassword('ClaveSegura123!'), 0, 0, now, now);
const userId = Number(inserted.lastInsertRowid);
const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

// ---------------- infraestructura de contexto falso ----------------

function makeReq(rawBody = null, headers = {}) {
  const chunks = rawBody === null ? [] : [Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody)];
  const req = Readable.from(chunks);
  req.headers = { ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function makeCtx(opts = {}) {
  const rawBody = opts.rawBody === undefined ? null : opts.rawBody;
  const headers = { ...(opts.headers || {}) };
  if (rawBody !== null) headers['content-length'] = String(rawBody.length);
  const res = {
    _headers: {},
    setHeader(name, value) { this._headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this._headers[String(name).toLowerCase()]; },
    end() { this.ended = true; }
  };
  return {
    db,
    config,
    user,
    session: { id: 's1' },
    services: { crypto, storage, db: dbMod, util, config, audit: null },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    req: makeReq(rawBody, headers),
    res,
    params: opts.params || {},
    query: opts.query || {},
    body: opts.body || {},
    ip: '127.0.0.1',
    method: opts.method || 'POST',
    path: opts.path || '/',
    cookies: opts.cookies || {}
  };
}

async function collect(stream) {
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  return Buffer.concat(parts);
}

async function expectApiError(fn, code) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof util.ApiError, `se esperaba ApiError, se recibio ${err && err.stack}`);
    assert.equal(err.code, code);
    return true;
  });
}

function fileRow(id) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

function usedBytes() {
  return Number(db.prepare('SELECT used_bytes FROM users WHERE id = ?').get(userId).used_bytes);
}

function cookieValue(res, name) {
  const raw = res.getHeader('Set-Cookie');
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : [String(raw)];
  for (const line of list) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(line);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

async function upload({ name, data, mime = 'application/octet-stream', folderId = null,
  fileId = null, baseVersion = null, declaredSha = 'auto' }) {
  const body = { name, folderId, size: data.length, mime };
  if (declaredSha === 'auto') body.sha256 = crypto.sha256Hex(data);
  else if (declaredSha !== null) body.sha256 = declaredSha;
  if (fileId !== null) body.fileId = fileId;
  if (baseVersion !== null) body.baseVersion = baseVersion;
  const init = await files.initUpload(makeCtx({ body }));
  assert.equal(init.status, 201);
  const { uploadId, chunkSize, totalChunks } = init.json;
  assert.equal(totalChunks, Math.max(1, Math.ceil(data.length / chunkSize)));
  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const chunk = data.subarray(start, Math.min(data.length, start + chunkSize));
    const res = await files.putChunk(makeCtx({
      params: { uploadId, index: String(i) },
      rawBody: chunk,
      headers: { 'content-type': 'application/octet-stream' }
    }));
    assert.equal(res.json.received.length, i + 1);
    assert.equal(res.json.complete, i === totalChunks - 1);
  }
  const done = await files.completeUpload(makeCtx({ params: { uploadId } }));
  assert.equal(done.status, 201);
  return done.json.file;
}

// ---------------- estado compartido entre pruebas ----------------

const chunkSize = config.chunkSize;
const smallData = Buffer.from('Contenido secreto de prueba 12345');
let smallFile = null;
const bigSize = chunkSize * 2 + Math.floor(chunkSize / 2);
const bigData = Buffer.alloc(bigSize);
for (let i = 0; i < bigSize; i++) bigData[i] = (i * 31 + 7) & 0xff;
const marker = Buffer.from('TEXTO-EN-CLARO-UNICO-NO-DEBE-VERSE');
marker.copy(bigData, chunkSize + 128);
let bigFile = null;

test('subida pequena: descarga completa, rango, blob cifrado y listado', async () => {
  smallFile = await upload({ name: 'nota.txt', data: smallData, mime: 'text/plain' });
  assert.equal(smallFile.version, 1);
  assert.equal(smallFile.size, smallData.length);
  assert.equal(smallFile.name, 'nota.txt');
  assert.equal(usedBytes(), smallData.length);

  const list = await files.listFiles(makeCtx({ method: 'GET' }));
  assert.equal(list.json.folder, null);
  assert.deepEqual(list.json.breadcrumb, []);
  const item = list.json.items.find((entry) => entry.id === smallFile.id);
  assert.ok(item, 'el archivo debe aparecer en el listado');
  assert.equal(item.kind, 'file');
  assert.equal(item.name, 'nota.txt');
  assert.equal(list.json.quota.used, smallData.length);
  assert.equal(list.json.quota.quota, 0);

  const got = await files.getFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(got.json.file.name, 'nota.txt');
  assert.equal(got.json.file.sha256, crypto.sha256Hex(smallData));

  const down = await files.downloadFile(makeCtx({
    method: 'GET',
    params: { id: String(smallFile.id) },
    headers: { range: 'bytes=0-7' }
  }));
  assert.equal(down.status, 206);
  assert.equal(down.headers['Content-Range'], `bytes 0-7/${smallData.length}`);
  assert.equal(down.headers['Content-Length'], '8');
  assert.deepEqual(await collect(down.stream), smallData.subarray(0, 8));

  const full = await files.downloadFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(full.status, 200);
  assert.equal(full.headers['Content-Type'], 'text/plain');
  assert.equal(full.headers['Content-Disposition'].startsWith('attachment'), true);
  assert.equal(full.headers['Accept-Ranges'], 'bytes');
  assert.deepEqual(await collect(full.stream), smallData);

  const row = fileRow(smallFile.id);
  const blob = readFileSync(storage.blobPath(config, row.uid, row.version));
  assert.equal(blob.includes(smallData), false, 'el blob no debe contener el texto en claro');
  assert.ok(blob.length > smallData.length, 'el blob debe incluir cabeceras y etiqueta GCM');

  const preview = await files.previewFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['Content-Security-Policy'], "default-src 'none'; sandbox");
  assert.equal(preview.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(preview.headers['Content-Disposition'].startsWith('inline'), true);
  assert.deepEqual(await collect(preview.stream), smallData);
});

test('subida de 2,5 trozos: tres trozos, descifrado identico y blob sin texto claro', async () => {
  bigFile = await upload({ name: 'grande.bin', data: bigData, mime: 'application/octet-stream' });
  assert.equal(bigFile.size, bigSize);
  assert.equal(bigFile.version, 1);
  const row = fileRow(bigFile.id);
  const blobPathValue = storage.blobPath(config, row.uid, 1);
  const blobSize = storage.blobSize(blobPathValue);
  const expected = 3 * 36 + bigData.length;
  assert.equal(blobSize, expected, 'los 3 registros cifrados deben tener 36 bytes de sobre cada uno');
  const blob = readFileSync(blobPathValue);
  assert.equal(blob.includes(marker), false, 'el marcador no debe aparecer en claro en el blob');

  const down = await files.downloadFile(makeCtx({ method: 'GET', params: { id: String(bigFile.id) } }));
  assert.equal(down.headers['Content-Length'], String(bigSize));
  const plain = await collect(down.stream);
  assert.equal(plain.length, bigSize);
  assert.equal(plain.equals(bigData), true);

  const mid = await files.downloadFile(makeCtx({
    method: 'GET',
    params: { id: String(bigFile.id) },
    headers: { range: `bytes=${chunkSize + 5}-${chunkSize * 2 + 9}` }
  }));
  assert.equal(mid.status, 206);
  assert.deepEqual(await collect(mid.stream), bigData.subarray(chunkSize + 5, chunkSize * 2 + 10));

  await expectApiError(
    () => files.previewFile(makeCtx({ method: 'GET', params: { id: String(bigFile.id) } })),
    'BAD_REQUEST'
  );
});

test('nueva version, listVersions, restoreVersion y conflicto de nombre', async () => {
  const second = Buffer.from('Segunda version del mismo archivo, mas larga que la primera.');
  const versioned = await upload({
    name: 'nota.txt',
    data: second,
    mime: 'text/plain',
    fileId: smallFile.id,
    baseVersion: 1
  });
  assert.equal(versioned.id, smallFile.id);
  assert.equal(versioned.version, 2);
  assert.equal(versioned.size, second.length);
  assert.equal(usedBytes(), second.length + bigSize, 'la cuota debe reflejar solo la version activa');

  const versions = await files.listVersions(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(versions.json.versions.length, 2);
  assert.equal(versions.json.versions[0].version, 2);
  assert.equal(versions.json.versions[0].current, true);
  assert.equal(versions.json.versions[1].version, 1);
  assert.equal(versions.json.versions[1].current, false);

  const downV2 = await files.downloadFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.deepEqual(await collect(downV2.stream), second);

  const downV1 = await files.downloadFile(makeCtx({
    method: 'GET',
    params: { id: String(smallFile.id) },
    query: { version: '1' }
  }));
  assert.equal(downV1.headers['Content-Length'], String(smallData.length));
  assert.deepEqual(await collect(downV1.stream), smallData);

  const restored = await files.restoreVersion(makeCtx({ params: { id: String(smallFile.id), version: '1' } }));
  assert.equal(restored.json.file.version, 3);
  assert.equal(restored.json.file.size, smallData.length);
  assert.equal(usedBytes(), smallData.length + bigSize);
  const afterRestore = await files.downloadFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.deepEqual(await collect(afterRestore.stream), smallData);
  const versionsAfter = await files.listVersions(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(versionsAfter.json.versions.length, 3);

  await expectApiError(
    () => files.initUpload(makeCtx({ body: { name: 'nota.txt', size: 4, fileId: smallFile.id, baseVersion: 99 } })),
    'CONFLICT'
  );
  await expectApiError(
    () => files.initUpload(makeCtx({ body: { name: 'nota.txt', size: 4 } })),
    'CONFLICT'
  );

  const found = await files.searchFiles(makeCtx({ method: 'GET', query: { q: 'NOTA' } }));
  assert.equal(found.json.items.length, 1);
  assert.equal(found.json.items[0].name, 'nota.txt');
  const none = await files.searchFiles(makeCtx({ method: 'GET', query: { q: 'inexistente-xyz' } }));
  assert.deepEqual(none.json.items, []);
});

test('carpetas: creacion, listado, renombrado, ciclos y cascada a papelera', async () => {
  const created = await files.createFolder(makeCtx({ body: { name: 'Docs' } }));
  assert.equal(created.status, 201);
  const docs = created.json.folder;
  const sub = (await files.createFolder(makeCtx({ body: { name: 'Sub', parentId: docs.id } }))).json.folder;
  assert.equal(sub.parentId, docs.id);

  const inside = await files.listFiles(makeCtx({ method: 'GET', query: { folderId: String(docs.id) } }));
  assert.equal(inside.json.folder.id, docs.id);
  assert.equal(inside.json.folder.name, 'Docs');
  assert.equal(inside.json.breadcrumb.length, 1);
  assert.equal(inside.json.breadcrumb[0].name, 'Docs');
  assert.equal(inside.json.items.length, 1);
  assert.equal(inside.json.items[0].kind, 'folder');
  assert.equal(inside.json.items[0].id, sub.id);

  const nested = await files.listFiles(makeCtx({ method: 'GET', query: { folderId: String(sub.id) } }));
  assert.deepEqual(nested.json.breadcrumb.map((crumb) => crumb.name), ['Docs', 'Sub']);

  const trashFileData = Buffer.from('Archivo dentro de la carpeta anidada');
  const trashFile = await upload({
    name: 'dentro.txt',
    data: trashFileData,
    mime: 'text/plain',
    folderId: sub.id
  });
  assert.equal(trashFile.folderId, sub.id);

  const renamed = await files.updateFolder(makeCtx({ params: { id: String(sub.id) }, body: { name: 'Sub2' } }));
  assert.equal(renamed.json.folder.name, 'Sub2');

  await expectApiError(
    () => files.updateFolder(makeCtx({ params: { id: String(docs.id) }, body: { parentId: sub.id } })),
    'BAD_REQUEST'
  );
  await expectApiError(
    () => files.updateFolder(makeCtx({ params: { id: String(docs.id) }, body: { parentId: docs.id } })),
    'BAD_REQUEST'
  );

  const usedBefore = usedBytes();
  const deleted = await files.deleteFolder(makeCtx({ method: 'DELETE', params: { id: String(docs.id) } }));
  assert.deepEqual(deleted, { noContent: true });
  assert.equal(usedBytes(), usedBefore - trashFileData.length);
  await expectApiError(
    () => files.getFile(makeCtx({ method: 'GET', params: { id: String(trashFile.id) } })),
    'NOT_FOUND'
  );
  const trash = await files.listTrash(makeCtx({ method: 'GET' }));
  const kinds = trash.json.items.map((item) => `${item.kind}:${item.name}`);
  assert.ok(kinds.includes('folder:Docs'));
  assert.ok(kinds.includes('folder:Sub2'));
  assert.ok(kinds.includes('file:dentro.txt'));

  // Restaurar el archivo debe restaurar tambien sus carpetas ancestras.
  await files.restoreTrash(makeCtx({ params: { kind: 'file', id: String(trashFile.id) } }));
  assert.equal(usedBytes(), usedBefore);
  const restoredFile = await files.getFile(makeCtx({ method: 'GET', params: { id: String(trashFile.id) } }));
  assert.equal(restoredFile.json.file.name, 'dentro.txt');
  const backInSub = await files.listFiles(makeCtx({ method: 'GET', query: { folderId: String(sub.id) } }));
  assert.equal(backInSub.json.items.some((item) => item.id === trashFile.id), true);
  const docsActive = await files.listFiles(makeCtx({ method: 'GET' }));
  assert.equal(docsActive.json.items.some((item) => item.kind === 'folder' && item.id === docs.id), true);

  // Cascada de nuevo y purga definitiva.
  await files.deleteFolder(makeCtx({ method: 'DELETE', params: { id: String(docs.id) } }));
  const row = fileRow(trashFile.id);
  const blobPathValue = storage.blobPath(config, row.uid, row.version);
  assert.equal(existsSync(blobPathValue), true);
  const usedAfterDelete = usedBytes();
  await files.purgeTrash(makeCtx({ method: 'DELETE', params: { kind: 'folder', id: String(docs.id) } }));
  assert.equal(usedBytes(), usedAfterDelete, 'la purga no debe descontar dos veces la cuota');
  assert.equal(existsSync(blobPathValue), false, 'la purga debe borrar los blobs');
  await expectApiError(
    () => files.getFile(makeCtx({ method: 'GET', params: { id: String(trashFile.id) } })),
    'NOT_FOUND'
  );
  const trashAfterPurge = await files.listTrash(makeCtx({ method: 'GET' }));
  assert.equal(trashAfterPurge.json.items.some((item) => item.name === 'dentro.txt'), false);
});

test('cuota excedida', async () => {
  db.prepare('UPDATE users SET quota_bytes = 10 WHERE id = ?').run(userId);
  await expectApiError(
    () => files.initUpload(makeCtx({ body: { name: 'cuota.txt', size: 11 } })),
    'QUOTA_EXCEEDED'
  );
  const list = await files.listFiles(makeCtx({ method: 'GET' }));
  assert.equal(list.json.quota.quota, 10);
  db.prepare('UPDATE users SET quota_bytes = 0 WHERE id = ?').run(userId);
  const unlimited = await files.listFiles(makeCtx({ method: 'GET' }));
  assert.equal(unlimited.json.quota.quota, 0);
});

test('papelera de archivo: borrar, listar, restaurar y purgar', async () => {
  const row = fileRow(smallFile.id);
  const blobPathValue = storage.blobPath(config, row.uid, row.version);
  const before = usedBytes();
  await files.deleteFile(makeCtx({ method: 'DELETE', params: { id: String(smallFile.id) } }));
  assert.equal(usedBytes(), before - smallData.length);
  await expectApiError(
    () => files.downloadFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } })),
    'NOT_FOUND'
  );
  const trash = await files.listTrash(makeCtx({ method: 'GET' }));
  const entry = trash.json.items.find((item) => item.id === smallFile.id && item.kind === 'file');
  assert.ok(entry);
  assert.equal(entry.name, 'nota.txt');
  assert.equal(entry.size, smallData.length);

  await files.restoreTrash(makeCtx({ params: { kind: 'file', id: String(smallFile.id) } }));
  assert.equal(usedBytes(), before);
  const active = await files.getFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } }));
  assert.equal(active.json.file.name, 'nota.txt');

  await files.deleteFile(makeCtx({ method: 'DELETE', params: { id: String(smallFile.id) } }));
  const usedAfterDelete = usedBytes();
  await files.purgeTrash(makeCtx({ method: 'DELETE', params: { kind: 'file', id: String(smallFile.id) } }));
  assert.equal(usedBytes(), usedAfterDelete);
  assert.equal(existsSync(blobPathValue), false);
  await expectApiError(
    () => files.getFile(makeCtx({ method: 'GET', params: { id: String(smallFile.id) } })),
    'NOT_FOUND'
  );
  const trashAfter = await files.listTrash(makeCtx({ method: 'GET' }));
  assert.equal(trashAfter.json.items.some((item) => item.id === smallFile.id), false);
});

test('nombres invalidos: rutas y caracteres prohibidos', async () => {
  await expectApiError(() => files.createFolder(makeCtx({ body: { name: '../evil' } })), 'BAD_REQUEST');
  await expectApiError(() => files.createFolder(makeCtx({ body: { name: 'a\\b' } })), 'BAD_REQUEST');
  await expectApiError(() => files.initUpload(makeCtx({ body: { name: '..', size: 1 } })), 'BAD_REQUEST');
  await expectApiError(() => files.initUpload(makeCtx({ body: { name: 'a/b.txt', size: 1 } })), 'BAD_REQUEST');
  await expectApiError(() => files.initUpload(makeCtx({ body: { name: 'valido.txt', size: -1 } })), 'BAD_REQUEST');
});

test('syncChanges: cursor, upsert y delete con nombre descifrado', async () => {
  const initial = await files.syncChanges(makeCtx({ method: 'GET', query: { since: '0', limit: '1000' } }));
  assert.equal(initial.json.hasMore, false);
  assert.ok(initial.json.changes.length > 0);
  const cursor = initial.json.cursor;
  assert.ok(Number.isInteger(cursor) && cursor > 0);

  const page = await files.syncChanges(makeCtx({ method: 'GET', query: { since: '0', limit: '2' } }));
  assert.equal(page.json.changes.length, 2);
  assert.equal(page.json.hasMore, true);
  assert.equal(page.json.cursor, page.json.changes[1].seq);

  const syncData = Buffer.from('archivo para sincronizar');
  const syncFile = await upload({ name: 'sync.txt', data: syncData, mime: 'text/plain' });
  const afterUpload = await files.syncChanges(makeCtx({ method: 'GET', query: { since: String(cursor) } }));
  assert.equal(afterUpload.json.hasMore, false);
  const upsert = afterUpload.json.changes.find((change) => change.id === syncFile.id && change.kind === 'file');
  assert.ok(upsert);
  assert.equal(upsert.action, 'upsert');
  assert.equal(upsert.name, 'sync.txt');
  assert.equal(upsert.version, 1);
  assert.equal(upsert.parentId, null);
  const nextCursor = afterUpload.json.cursor;

  await files.deleteFile(makeCtx({ method: 'DELETE', params: { id: String(syncFile.id) } }));
  const afterDelete = await files.syncChanges(makeCtx({ method: 'GET', query: { since: String(nextCursor) } }));
  const removed = afterDelete.json.changes.find((change) => change.id === syncFile.id && change.kind === 'file');
  assert.ok(removed);
  assert.equal(removed.action, 'delete');
  assert.equal(removed.name, 'sync.txt');
  await files.purgeTrash(makeCtx({ method: 'DELETE', params: { kind: 'file', id: String(syncFile.id) } }));

  const noChanges = await files.syncChanges(makeCtx({ method: 'GET', query: { since: String(afterDelete.json.cursor) } }));
  assert.deepEqual(noChanges.json.changes, []);
  assert.equal(noChanges.json.hasMore, false);
  assert.equal(noChanges.json.cursor, afterDelete.json.cursor);

  await expectApiError(
    () => files.syncChanges(makeCtx({ method: 'GET', query: { since: '-5' } })),
    'BAD_REQUEST'
  );
});

test('enlaces compartidos: contrasena, caducidad, contador y revocacion', async () => {
  const created = await shares.createShare(makeCtx({
    body: { fileId: bigFile.id, password: 'ClaveDelEnlace123!', expiresInHours: 1, maxDownloads: 2 }
  }));
  assert.equal(created.status, 201);
  const share = created.json.share;
  assert.equal(share.url, `${config.publicBaseUrl.replace(/\/+$/, '')}/s/${share.token}`);
  assert.ok(share.expiresAt > Date.now());
  assert.equal(share.maxDownloads, 2);

  const info = await shares.publicInfo(makeCtx({ method: 'GET', params: { token: share.token } }));
  assert.equal(info.json.name, 'grande.bin');
  assert.equal(info.json.size, bigSize);
  assert.equal(info.json.kind, 'file');
  assert.equal(info.json.requiresPassword, true);
  assert.equal(info.json.allowDownload, true);

  await expectApiError(
    () => shares.publicDownload(makeCtx({ method: 'GET', params: { token: share.token } })),
    'UNAUTHORIZED'
  );
  await expectApiError(
    () => shares.publicUnlock(makeCtx({ body: { password: 'incorrecta' }, params: { token: share.token } })),
    'UNAUTHORIZED'
  );

  const unlockCtx = makeCtx({ body: { password: 'ClaveDelEnlace123!' }, params: { token: share.token } });
  const unlocked = await shares.publicUnlock(unlockCtx);
  assert.deepEqual(unlocked, { noContent: true });
  const shareCookie = cookieValue(unlockCtx.res, 'np_share');
  assert.ok(shareCookie, 'debe emitirse la cookie np_share');
  const setCookieHeader = String(unlockCtx.res.getHeader('Set-Cookie'));
  assert.match(setCookieHeader, /HttpOnly/i);
  assert.doesNotMatch(setCookieHeader, /Secure/i, 'sin TLS la cookie no debe marcarse Secure');

  const downloadCtx = makeCtx({
    method: 'GET',
    params: { token: share.token },
    cookies: { np_share: shareCookie }
  });
  const downloaded = await shares.publicDownload(downloadCtx);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers['Content-Disposition'].startsWith('attachment'), true);
  assert.equal((await collect(downloaded.stream)).equals(bigData), true);

  const second = await shares.publicDownload(makeCtx({
    method: 'GET', params: { token: share.token }, cookies: { np_share: shareCookie }
  }));
  assert.equal((await collect(second.stream)).equals(bigData), true);
  await expectApiError(
    () => shares.publicDownload(makeCtx({ method: 'GET', params: { token: share.token }, cookies: { np_share: shareCookie } })),
    'FORBIDDEN'
  );
  const exhausted = await shares.publicInfo(makeCtx({ method: 'GET', params: { token: share.token } }));
  assert.equal(exhausted.json.allowDownload, false);
  const counter = db.prepare('SELECT download_count FROM shares WHERE id = ?').get(share.id);
  assert.equal(counter.download_count, 2);

  // Caducidad: un enlace expirado ya no existe publicamente.
  const expiring = (await shares.createShare(makeCtx({
    body: { fileId: bigFile.id, expiresInHours: 1 }
  }))).json.share;
  db.prepare('UPDATE shares SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiring.id);
  await expectApiError(
    () => shares.publicInfo(makeCtx({ method: 'GET', params: { token: expiring.token } })),
    'NOT_FOUND'
  );

  // Enlace sin contrasena y revocacion.
  const open = (await shares.createShare(makeCtx({ body: { fileId: bigFile.id } }))).json.share;
  const openInfo = await shares.publicInfo(makeCtx({ method: 'GET', params: { token: open.token } }));
  assert.equal(openInfo.json.requiresPassword, false);
  const openDownload = await shares.publicDownload(makeCtx({ method: 'GET', params: { token: open.token } }));
  assert.equal((await collect(openDownload.stream)).equals(bigData), true);
  await shares.revokeShare(makeCtx({ method: 'DELETE', params: { id: String(open.id) } }));
  await expectApiError(
    () => shares.publicInfo(makeCtx({ method: 'GET', params: { token: open.token } })),
    'NOT_FOUND'
  );

  const listed = await shares.listShares(makeCtx({ method: 'GET' }));
  assert.equal(listed.json.shares.length, 3);
  const listedShare = listed.json.shares.find((entry) => entry.id === share.id);
  assert.equal(listedShare.requiresPassword, true);
  assert.equal(listedShare.fileId, bigFile.id);
  await expectApiError(
    () => shares.createShare(makeCtx({ body: { fileId: 999999 } })),
    'NOT_FOUND'
  );
  await expectApiError(
    () => shares.createShare(makeCtx({ body: { fileId: bigFile.id, expiresInHours: 0 } })),
    'BAD_REQUEST'
  );
});

test('updateFile: renombrar y mover entre carpetas', async () => {
  const destino = (await files.createFolder(makeCtx({ body: { name: 'Destino' } }))).json.folder;
  const moved = await files.updateFile(makeCtx({
    method: 'PATCH',
    params: { id: String(bigFile.id) },
    body: { name: 'renombrado.bin', folderId: destino.id }
  }));
  assert.equal(moved.json.file.name, 'renombrado.bin');
  assert.equal(moved.json.file.folderId, destino.id);
  const inDestino = await files.listFiles(makeCtx({ method: 'GET', query: { folderId: String(destino.id) } }));
  assert.equal(inDestino.json.items.some((item) => item.id === bigFile.id), true);
  const root = await files.listFiles(makeCtx({ method: 'GET' }));
  assert.equal(root.json.items.some((item) => item.kind === 'file' && item.id === bigFile.id), false);

  await upload({ name: 'colision.txt', data: Buffer.from('x'), mime: 'text/plain', folderId: destino.id });
  await expectApiError(
    () => files.updateFile(makeCtx({
      method: 'PATCH',
      params: { id: String(bigFile.id) },
      body: { name: 'colision.txt' }
    })),
    'CONFLICT'
  );
  await expectApiError(
    () => files.updateFile(makeCtx({
      method: 'PATCH',
      params: { id: String(bigFile.id) },
      body: { folderId: 999999 }
    })),
    'NOT_FOUND'
  );
  await expectApiError(
    () => files.updateFile(makeCtx({
      method: 'PATCH',
      params: { id: String(999999) },
      body: { name: 'x.txt' }
    })),
    'NOT_FOUND'
  );
});

test('archivo vacio: un trozo de 0 bytes', async () => {
  const empty = await upload({ name: 'vacio.txt', data: Buffer.alloc(0), mime: 'text/plain' });
  assert.equal(empty.size, 0);
  assert.equal(empty.version, 1);
  const row = fileRow(empty.id);
  assert.equal(storage.blobSize(storage.blobPath(config, row.uid, 1)), 36);
  const down = await files.downloadFile(makeCtx({ method: 'GET', params: { id: String(empty.id) } }));
  assert.equal(down.headers['Content-Length'], '0');
  assert.equal((await collect(down.stream)).length, 0);
});

test('cancelUpload borra la subida temporal', async () => {
  const init = await files.initUpload(makeCtx({ body: { name: 'cancelada.bin', size: 10 } }));
  const uploadId = init.json.uploadId;
  const uploadDir = path.join(config.paths.uploads, uploadId);
  assert.equal(existsSync(uploadDir), true);
  await files.cancelUpload(makeCtx({ method: 'DELETE', params: { uploadId } }));
  assert.equal(existsSync(uploadDir), false);
  await expectApiError(
    () => files.putChunk(makeCtx({ params: { uploadId, index: '0' }, rawBody: Buffer.alloc(10) })),
    'NOT_FOUND'
  );
});

test('errores de subida: trozo repetido, tamano incorrecto y sha256 no coincidente', async () => {
  const data = Buffer.alloc(100, 7);
  const init = await files.initUpload(makeCtx({ body: { name: 'errores.bin', size: data.length } }));
  const { uploadId } = init.json;
  const chunk = data;
  await files.putChunk(makeCtx({ params: { uploadId, index: '0' }, rawBody: chunk }));
  await expectApiError(
    () => files.putChunk(makeCtx({ params: { uploadId, index: '0' }, rawBody: chunk })),
    'BAD_REQUEST'
  );
  await expectApiError(
    () => files.putChunk(makeCtx({ params: { uploadId, index: '1' }, rawBody: chunk })),
    'BAD_REQUEST'
  );

  const bad = Buffer.alloc(50, 1);
  const init2 = await files.initUpload(makeCtx({
    body: { name: 'sha.bin', size: bad.length, sha256: 'a'.repeat(64) }
  }));
  await files.putChunk(makeCtx({ params: { uploadId: init2.json.uploadId, index: '0' }, rawBody: bad }));
  await expectApiError(
    () => files.completeUpload(makeCtx({ params: { uploadId: init2.json.uploadId } })),
    'BAD_REQUEST'
  );
});

test('retencion de versiones: conserva las N ultimas y borra blobs antiguos', async () => {
  const previous = config.versionRetention;
  config.versionRetention = 2;
  try {
    let retFile = await upload({ name: 'ret.bin', data: Buffer.from('version uno') });
    retFile = await upload({
      name: 'ret.bin',
      data: Buffer.from('version dos mas larga'),
      fileId: retFile.id,
      baseVersion: 1
    });
    retFile = await upload({
      name: 'ret.bin',
      data: Buffer.from('version tres aun mas larga'),
      fileId: retFile.id,
      baseVersion: 2
    });
    assert.equal(retFile.version, 3);
    const versions = await files.listVersions(makeCtx({ method: 'GET', params: { id: String(retFile.id) } }));
    assert.deepEqual(versions.json.versions.map((entry) => entry.version), [3, 2]);
    const row = fileRow(retFile.id);
    assert.equal(existsSync(storage.blobPath(config, row.uid, 1)), false, 'la version 1 quedo fuera de retencion');
    assert.equal(existsSync(storage.blobPath(config, row.uid, 2)), true);
    assert.equal(existsSync(storage.blobPath(config, row.uid, 3)), true);
    await expectApiError(
      () => files.restoreVersion(makeCtx({ params: { id: String(retFile.id), version: '1' } })),
      'NOT_FOUND'
    );
  } finally {
    config.versionRetention = previous;
  }
});

test('emptyTrash purga en bloque archivos y carpetas de la papelera', async () => {
  const one = await upload({ name: 'basura1.txt', data: Buffer.from('uno') });
  const two = await upload({ name: 'basura2.txt', data: Buffer.from('dos') });
  const dir = (await files.createFolder(makeCtx({ body: { name: 'BasuraDir' } }))).json.folder;
  const three = await upload({ name: 'basura3.txt', data: Buffer.from('tres'), folderId: dir.id });

  await files.deleteFile(makeCtx({ method: 'DELETE', params: { id: String(one.id) } }));
  await files.deleteFile(makeCtx({ method: 'DELETE', params: { id: String(two.id) } }));
  await files.deleteFolder(makeCtx({ method: 'DELETE', params: { id: String(dir.id) } }));

  const before = await files.listTrash(makeCtx({ method: 'GET' }));
  const names = before.json.items.map((item) => item.name);
  for (const name of ['basura1.txt', 'basura2.txt', 'basura3.txt', 'BasuraDir']) {
    assert.ok(names.includes(name), `la papelera debe contener ${name}`);
  }
  const used = usedBytes();
  const oneRow = fileRow(one.id);
  const blob = storage.blobPath(config, oneRow.uid, oneRow.version);
  assert.equal(existsSync(blob), true);

  await files.emptyTrash(makeCtx({ method: 'POST' }));
  const after = await files.listTrash(makeCtx({ method: 'GET' }));
  assert.deepEqual(after.json.items, []);
  assert.equal(usedBytes(), used, 'vaciar la papelera no debe descontar la cuota otra vez');
  assert.equal(existsSync(blob), false, 'los blobs de la papelera deben borrarse');
  for (const id of [one.id, two.id, three.id]) {
    await expectApiError(
      () => files.getFile(makeCtx({ method: 'GET', params: { id: String(id) } })),
      'NOT_FOUND'
    );
  }
});

after(async () => {
  try { db.close(); } catch { /* nada que cerrar */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* limpieza best effort */ }
});
