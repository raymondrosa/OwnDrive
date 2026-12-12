// Plano de datos: carpetas, archivos, versiones, subidas, papelera, busqueda y feed de cambios.
// Todos los handlers tienen la firma async handler(ctx) -> Resultado y NUNCA escriben en res.
import {
  createReadStream, createWriteStream, existsSync, renameSync, statSync, unlinkSync
} from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as crypto from './crypto.js';
import * as dbMod from './db.js';
import * as storage from './storage.js';
import * as util from './util.js';

const ACTIVE = 'active';
const DELETED = 'deleted';
const MAX_SEARCH = 200;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

// ---------------- utilidades internas ----------------

function decryptName(enc) {
  return crypto.decryptMeta(enc);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function parseId(raw, label = 'id') {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new util.ApiError('BAD_REQUEST', `Identificador de ${label} invalido`);
  }
  return n;
}

function normalizeFolderId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '' || text === 'null') return null;
  }
  const n = Number(raw);
  if (n === 0) return null;
  if (!Number.isInteger(n) || n < 0) throw new util.ApiError('BAD_REQUEST', 'folderId invalido');
  return n;
}

function normalizeMime(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new util.ApiError('BAD_REQUEST', 'mime invalido');
  const mime = raw.trim();
  if (!mime || mime.length > 255 || /[\u0000-\u001f\u007f]/.test(mime)) {
    throw new util.ApiError('BAD_REQUEST', 'mime invalido');
  }
  return mime;
}

function normalizeSha256(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.trim())) {
    throw new util.ApiError('BAD_REQUEST', 'sha256 invalido');
  }
  return raw.trim().toLowerCase();
}

function chunkSizeOf(config) {
  return Math.max(1, Math.floor(Number(config && config.chunkSize) || 1048576));
}

function chunkCount(size, chunkSize) {
  const bytes = Number(size) || 0;
  const chunk = Math.max(1, Number(chunkSize) || 1048576);
  return Math.max(1, Math.ceil(bytes / chunk));
}

function fileDto(row) {
  return {
    id: row.id,
    name: decryptName(row.name_enc),
    size: row.size,
    mime: row.mime,
    sha256: row.sha256,
    version: row.version,
    folderId: row.folder_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function folderDto(row) {
  return {
    id: row.id,
    name: decryptName(row.name_enc),
    parentId: row.parent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function currentUser(ctx) {
  const id = ctx.user && ctx.user.id;
  if (!id) throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new util.ApiError('UNAUTHORIZED', 'Usuario no disponible', 401);
  return row;
}

function effectiveQuota(ctx, user) {
  const own = Number(user.quota_bytes) || 0;
  if (own > 0) return own;
  const configured = Number(ctx.config && ctx.config.defaultQuotaBytes) || 0;
  if (configured > 0) return configured;
  try {
    return Number(dbMod.defaultQuota(ctx.db)) || 0;
  } catch {
    return 0;
  }
}

function activeFolderOrThrow(ctx, folderId) {
  const row = ctx.db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ? AND state = ?')
    .get(folderId, ctx.user.id, ACTIVE);
  if (!row) throw new util.ApiError('NOT_FOUND', 'Carpeta no encontrada', 404);
  return row;
}

function activeFileOrThrow(ctx, fileId) {
  const row = ctx.db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ? AND state = ?')
    .get(fileId, ctx.user.id, ACTIVE);
  if (!row) throw new util.ApiError('NOT_FOUND', 'Archivo no encontrado', 404);
  return row;
}

function conflictServerFile(message, row) {
  return new util.ApiError('CONFLICT', message, 409, { serverFile: fileDto(row) });
}

function findActiveFileByName(db, userId, folderId, nameHash, excludeId = null) {
  const rows = folderId === null
    ? db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? AND name_hash = ? AND folder_id IS NULL')
      .all(userId, ACTIVE, nameHash)
    : db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? AND name_hash = ? AND folder_id = ?')
      .all(userId, ACTIVE, nameHash, folderId);
  return rows.find((row) => excludeId === null || row.id !== excludeId) || null;
}

function findActiveFolderByName(db, userId, parentId, nameHash, excludeId = null) {
  const rows = parentId === null
    ? db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? AND name_hash = ? AND parent_id IS NULL')
      .all(userId, ACTIVE, nameHash)
    : db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? AND name_hash = ? AND parent_id = ?')
      .all(userId, ACTIVE, nameHash, parentId);
  return rows.find((row) => excludeId === null || row.id !== excludeId) || null;
}

function chunked(list, size = 500) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function selectIn(db, prefix, suffix, fixed, ids) {
  const out = [];
  for (const part of chunked(ids)) {
    const ph = part.map(() => '?').join(',');
    out.push(...db.prepare(`${prefix} IN (${ph})${suffix || ''}`).all(...fixed, ...part));
  }
  return out;
}

function runIn(db, prefix, suffix, fixed, ids) {
  for (const part of chunked(ids)) {
    const ph = part.map(() => '?').join(',');
    db.prepare(`${prefix} IN (${ph})${suffix || ''}`).run(...fixed, ...part);
  }
}

function folderSubtreeIds(db, userId, folderId) {
  return db.prepare(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM folders WHERE id = ? AND user_id = ?
       UNION ALL
       SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id WHERE f.user_id = ?
     ) SELECT id FROM sub`
  ).all(folderId, userId, userId).map((row) => row.id);
}

function versionRowsForFiles(db, fileIds) {
  if (!fileIds.length) return [];
  return selectIn(db, 'SELECT * FROM file_versions WHERE file_id', '', [], fileIds);
}

function applyVersionRetention(db, config, fileId) {
  const raw = Number(config && config.versionRetention);
  const keep = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 20;
  const rows = db.prepare('SELECT version FROM file_versions WHERE file_id = ? ORDER BY version DESC').all(fileId);
  const remove = rows.slice(keep).map((row) => row.version);
  if (remove.length) {
    const ph = remove.map(() => '?').join(',');
    db.prepare(`DELETE FROM file_versions WHERE file_id = ? AND version IN (${ph})`).run(fileId, ...remove);
  }
  return remove;
}

async function removeBlobsFor(config, uid, versions) {
  for (const version of versions) {
    try {
      await storage.removeBlob(config, uid, version);
    } catch { /* un blob ausente no debe romper la operacion */ }
  }
}

async function auditLog(ctx, entry) {
  try {
    const log = ctx.services && ctx.services.audit && ctx.services.audit.log;
    if (typeof log === 'function' && ctx.db) {
      await log(ctx.db, {
        userId: ctx.user ? ctx.user.id : null,
        username: null,
        ip: ctx.ip || null,
        target: null,
        detail: null,
        ...entry
      });
    }
  } catch { /* la auditoria no debe romper la peticion */ }
}

// Divide un flujo de disco en el resultado HTTP de contenido (completo o por rango).
export function buildFileStream(ctx, { file, versionRow = null, inline = false, extraHeaders = null }) {
  const config = ctx.config;
  const version = versionRow ? versionRow.version : file.version;
  const size = versionRow ? versionRow.size : file.size;
  const mime = (versionRow ? versionRow.mime : file.mime) || 'application/octet-stream';
  const wrapped = versionRow ? versionRow.dek_wrapped : file.dek_wrapped;
  const chunkSize = chunkSizeOf(config);
  const totalChunks = chunkCount(size, chunkSize);
  const name = decryptName(file.name_enc);
  const blob = storage.blobPath(config, file.uid, version);
  if (!existsSync(blob)) throw new util.ApiError('NOT_FOUND', 'Contenido no disponible', 404);
  const dek = crypto.unwrapDek(wrapped);
  const headers = {
    'Content-Type': mime,
    'Content-Disposition': util.contentDisposition(name, inline ? 'inline' : 'attachment'),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...(inline ? { 'Content-Security-Policy': "default-src 'none'; sandbox" } : {}),
    ...(extraHeaders || {})
  };
  const rangeHeader = ctx.req && ctx.req.headers ? ctx.req.headers.range : null;
  const range = util.parseRange(rangeHeader, size);
  if (range) {
    const buffer = crypto.decryptRangeToBuffer(blob, {
      dek,
      uid: file.uid,
      version,
      totalChunks,
      chunkSize,
      start: range.start,
      end: range.end
    });
    return {
      stream: Readable.from([buffer]),
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(buffer.length),
        'Content-Range': `bytes ${range.start}-${range.end}/${size}`
      }
    };
  }
  const stream = createReadStream(blob).pipe(crypto.createDecryptTransform({
    dek,
    uid: file.uid,
    version,
    totalChunks,
    chunkSize
  }));
  return { stream, status: 200, headers: { ...headers, 'Content-Length': String(size) } };
}

// ---------------- carpetas y listado ----------------

export async function listFiles(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const query = ctx.query || {};
  const folderId = normalizeFolderId(query.folderId);
  let folder = null;
  const breadcrumb = [];
  if (folderId !== null) {
    const row = activeFolderOrThrow(ctx, folderId);
    const chain = [];
    let node = row;
    let guard = 0;
    while (node && guard++ < 1000) {
      chain.push({ id: node.id, name: decryptName(node.name_enc) });
      if (node.parent_id === null) break;
      node = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(node.parent_id, user.id);
    }
    chain.reverse();
    breadcrumb.push(...chain);
    folder = { id: row.id, name: chain[chain.length - 1].name };
  }

  const folderRows = folderId === null
    ? db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? AND parent_id IS NULL ORDER BY id')
      .all(user.id, ACTIVE)
    : db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? AND parent_id = ? ORDER BY id')
      .all(user.id, ACTIVE, folderId);
  const fileRows = folderId === null
    ? db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? AND folder_id IS NULL ORDER BY id')
      .all(user.id, ACTIVE)
    : db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? AND folder_id = ? ORDER BY id')
      .all(user.id, ACTIVE, folderId);

  const byName = (a, b) => {
    const x = String(a.name).toLowerCase();
    const y = String(b.name).toLowerCase();
    if (x === y) return a.kind === b.kind ? a.id - b.id : (a.kind === 'folder' ? -1 : 1);
    return x < y ? -1 : 1;
  };

  const folders = folderRows.map((row) => ({ kind: 'folder', ...folderDto(row) })).sort(byName);
  const files = fileRows.map((row) => ({ kind: 'file', ...fileDto(row) })).sort(byName);
  const items = [...folders, ...files];

  return {
    json: {
      folder,
      breadcrumb,
      items,
      quota: { used: Number(user.used_bytes) || 0, quota: effectiveQuota(ctx, user) }
    }
  };
}

export async function createFolder(ctx) {
  const { db } = ctx;
  const body = ctx.body || {};
  const user = currentUser(ctx);
  const name = util.validateName(body.name);
  const nameHash = crypto.hashName(name);
  const parentId = normalizeFolderId(body.parentId);
  if (parentId !== null) activeFolderOrThrow(ctx, parentId);
  if (findActiveFolderByName(db, user.id, parentId, nameHash)) {
    throw new util.ApiError('CONFLICT', 'Ya existe una carpeta con ese nombre', 409);
  }
  const now = dbMod.nowMs();
  const info = db.prepare(
    'INSERT INTO folders (user_id, parent_id, name_enc, name_hash, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)'
  ).run(user.id, parentId, crypto.encryptMeta(name), nameHash, ACTIVE, now, now);
  const folderId = Number(info.lastInsertRowid);
  dbMod.recordChange(db, user.id, 'folder', folderId, 'upsert', null);
  await auditLog(ctx, { action: 'folder.create', target: String(folderId) });
  const row = db.prepare('SELECT * FROM folders WHERE id = ?').get(folderId);
  return { json: { folder: folderDto(row) }, status: 201 };
}

export async function updateFolder(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const body = ctx.body || {};
  const user = currentUser(ctx);
  const folderId = parseId(params.id, 'carpeta');
  const row = activeFolderOrThrow(ctx, folderId);

  let name = decryptName(row.name_enc);
  let nameHash = row.name_hash;
  let parentId = row.parent_id;
  if (hasOwn(body, 'name')) {
    name = util.validateName(body.name);
    nameHash = crypto.hashName(name);
  }
  if (hasOwn(body, 'parentId')) {
    parentId = normalizeFolderId(body.parentId);
    if (parentId !== null) {
      activeFolderOrThrow(ctx, parentId);
      if (parentId === folderId) throw new util.ApiError('BAD_REQUEST', 'Una carpeta no puede contenerse a si misma');
      let node = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(parentId, user.id);
      let guard = 0;
      while (node && guard++ < 1000) {
        if (node.id === folderId) {
          throw new util.ApiError('BAD_REQUEST', 'No se puede mover una carpeta dentro de si misma');
        }
        if (node.parent_id === null) break;
        node = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(node.parent_id, user.id);
      }
    }
  }
  if (findActiveFolderByName(db, user.id, parentId, nameHash, folderId)) {
    throw new util.ApiError('CONFLICT', 'Ya existe una carpeta con ese nombre en el destino', 409);
  }
  db.prepare('UPDATE folders SET name_enc = ?, name_hash = ?, parent_id = ?, updated_at = ? WHERE id = ?')
    .run(crypto.encryptMeta(name), nameHash, parentId, dbMod.nowMs(), folderId);
  dbMod.recordChange(db, user.id, 'folder', folderId, 'upsert', null);
  await auditLog(ctx, { action: 'folder.update', target: String(folderId) });
  const fresh = db.prepare('SELECT * FROM folders WHERE id = ?').get(folderId);
  return { json: { folder: folderDto(fresh) } };
}

export async function deleteFolder(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const folderId = parseId(params.id, 'carpeta');
  const row = activeFolderOrThrow(ctx, folderId);
  const folderIds = folderSubtreeIds(db, user.id, folderId);
  if (!folderIds.length) throw new util.ApiError('NOT_FOUND', 'Carpeta no encontrada', 404);
  const folders = selectIn(db, 'SELECT * FROM folders WHERE user_id = ? AND state = ? AND id',
    '', [user.id, ACTIVE], folderIds);
  const files = selectIn(db, 'SELECT * FROM files WHERE user_id = ? AND state = ? AND folder_id',
    '', [user.id, ACTIVE], folderIds);
  const now = dbMod.nowMs();
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  dbMod.tx(db, () => {
    if (folders.length) {
      runIn(db, 'UPDATE folders SET state = ?, deleted_at = ?, updated_at = ? WHERE user_id = ? AND id',
        '', [DELETED, now, now, user.id], folders.map((folder) => folder.id));
    }
    if (files.length) {
      runIn(db, 'UPDATE files SET state = ?, deleted_at = ?, updated_at = ? WHERE user_id = ? AND id',
        '', [DELETED, now, now, user.id], files.map((file) => file.id));
    }
    if (totalBytes > 0) dbMod.addUsedBytes(db, user.id, -totalBytes);
    for (const item of folders) dbMod.recordChange(db, user.id, 'folder', item.id, 'delete', null);
    for (const item of files) dbMod.recordChange(db, user.id, 'file', item.id, 'delete', null);
  });
  await auditLog(ctx, { action: 'folder.delete', target: String(row.id) });
  return { noContent: true };
}

// ---------------- subidas ----------------

export async function initUpload(ctx) {
  const { db } = ctx;
  const body = ctx.body || {};
  const user = currentUser(ctx);
  const name = util.validateName(body.name);
  const nameHash = crypto.hashName(name);
  const folderId = normalizeFolderId(body.folderId);
  if (folderId !== null) activeFolderOrThrow(ctx, folderId);
  const size = Number(body.size);
  if (!Number.isInteger(size) || size < 0) {
    throw new util.ApiError('BAD_REQUEST', 'Tamano de archivo invalido');
  }
  const maxBytes = Number(ctx.config && ctx.config.maxUploadBytes) || 0;
  if (maxBytes > 0 && size > maxBytes) {
    throw new util.ApiError('PAYLOAD_TOO_LARGE', 'El archivo supera el tamano maximo permitido', 413);
  }
  const mime = normalizeMime(body.mime);
  const declaredSha = normalizeSha256(body.sha256);

  let target = null;
  if (body.fileId !== undefined && body.fileId !== null && body.fileId !== '') {
    target = activeFileOrThrow(ctx, parseId(body.fileId, 'archivo'));
    if (body.baseVersion !== undefined && body.baseVersion !== null && body.baseVersion !== '') {
      const base = Number(body.baseVersion);
      if (!Number.isInteger(base) || base < 1) {
        throw new util.ApiError('BAD_REQUEST', 'baseVersion invalida');
      }
      if (base !== target.version) {
        throw conflictServerFile('El archivo cambio en el servidor', target);
      }
    }
  }

  const collision = findActiveFileByName(db, user.id, folderId, nameHash, target ? target.id : null);
  if (collision) throw conflictServerFile('El nombre ya existe en la carpeta', collision);

  const quota = effectiveQuota(ctx, user);
  const prevSize = target ? Number(target.size) || 0 : 0;
  if (quota > 0 && (Number(user.used_bytes) || 0) - prevSize + size > quota) {
    throw new util.ApiError('QUOTA_EXCEEDED', 'No hay espacio suficiente en la cuota', 409);
  }

  const chunkSize = chunkSizeOf(ctx.config);
  const totalChunks = Math.max(1, Math.ceil(size / chunkSize));
  const uploadId = util.randomId(16);
  const now = dbMod.nowMs();
  db.prepare(
    `INSERT INTO uploads (id, user_id, name_enc, name_hash, folder_id, file_id, base_version, size, mime,
       sha256, chunk_size, total_chunks, received, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(uploadId, user.id, crypto.encryptMeta(name), nameHash, folderId, target ? target.id : null,
    target ? target.version : null, size, mime, declaredSha, chunkSize, totalChunks, '[]', now, now + UPLOAD_TTL_MS);
  storage.ensureUploadDir(ctx.config, uploadId);
  return { json: { uploadId, chunkSize, totalChunks, nextChunk: 0 }, status: 201 };
}

export async function putChunk(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const uploadId = String(params.uploadId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uploadId)) {
    throw new util.ApiError('BAD_REQUEST', 'uploadId invalido');
  }
  const upload = db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(uploadId, user.id);
  if (!upload) throw new util.ApiError('NOT_FOUND', 'Subida no encontrada', 404);
  if (Number(upload.expires_at) <= dbMod.nowMs()) {
    db.prepare('DELETE FROM uploads WHERE id = ?').run(uploadId);
    await storage.removeUpload(ctx.config, uploadId);
    throw new util.ApiError('NOT_FOUND', 'La subida expiro', 404);
  }
  const index = Number(params.index);
  const totalChunks = Number(upload.total_chunks);
  if (!Number.isInteger(index) || index < 0 || index >= totalChunks) {
    throw new util.ApiError('BAD_REQUEST', 'Indice de trozo invalido');
  }
  let received = [];
  try {
    received = JSON.parse(upload.received || '[]');
  } catch {
    received = [];
  }
  if (!Array.isArray(received)) received = [];
  received = received.filter((value) => Number.isInteger(value));
  if (received.includes(index)) {
    throw new util.ApiError('BAD_REQUEST', 'Ese trozo ya fue recibido');
  }

  const chunkSize = Number(upload.chunk_size) || chunkSizeOf(ctx.config);
  const size = Number(upload.size) || 0;
  const expected = index === totalChunks - 1 ? size - index * chunkSize : chunkSize;
  const buffer = await util.readRaw(ctx.req, chunkSize);
  if (buffer.length !== expected) {
    throw new util.ApiError('BAD_REQUEST', `Tamano de trozo incorrecto (${buffer.length} != ${expected})`);
  }
  storage.writeUploadChunk(ctx.config, uploadId, index, buffer);
  received.push(index);
  received.sort((a, b) => a - b);
  db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(JSON.stringify(received), uploadId);
  return { json: { received, complete: received.length === totalChunks } };
}

export async function completeUpload(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const uploadId = String(params.uploadId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uploadId)) {
    throw new util.ApiError('BAD_REQUEST', 'uploadId invalido');
  }
  const upload = db.prepare('SELECT * FROM uploads WHERE id = ? AND user_id = ?').get(uploadId, user.id);
  if (!upload) throw new util.ApiError('NOT_FOUND', 'Subida no encontrada', 404);

  const totalChunks = Number(upload.total_chunks);
  const size = Number(upload.size) || 0;
  const onDisk = storage.receivedChunks(ctx.config, uploadId);
  const complete = onDisk.length === totalChunks && onDisk.every((value, i) => value === i);
  if (!complete) {
    throw new util.ApiError('BAD_REQUEST', 'Faltan trozos de la subida', 400, { received: onDisk });
  }
  const chunkPaths = [];
  let sum = 0;
  for (let i = 0; i < totalChunks; i++) {
    const filePath = storage.chunkPath(ctx.config, uploadId, i);
    const info = statSync(filePath);
    sum += info.size;
    chunkPaths.push(filePath);
  }
  if (sum !== size) {
    throw new util.ApiError('BAD_REQUEST', 'El tamano de los trozos no coincide con el declarado');
  }

  const target = upload.file_id === null
    ? null
    : db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(upload.file_id, user.id);
  if (upload.file_id !== null && !target) {
    throw new util.ApiError('NOT_FOUND', 'El archivo original ya no existe', 404);
  }
  if (target && target.state !== ACTIVE) {
    throw new util.ApiError('CONFLICT', 'El archivo ya no esta activo', 409);
  }
  if (target && upload.base_version !== null && Number(upload.base_version) !== Number(target.version)) {
    throw conflictServerFile('El archivo cambio en el servidor', target);
  }

  const uid = target ? target.uid : util.randomId(16);
  const version = target ? Number(target.version) + 1 : 1;
  const destPath = storage.blobPath(ctx.config, uid, version);
  const dek = crypto.generateDek();
  const wrapped = crypto.wrapDek(dek);
  let encrypted;
  try {
    encrypted = await storage.encryptUpload({
      config: ctx.config,
      uploadId,
      chunkPaths,
      dek,
      uid,
      version,
      totalChunks,
      destPath
    });
  } catch (err) {
    try { await storage.removeBlob(ctx.config, uid, version); } catch { /* nada que limpiar */ }
    throw new util.ApiError('INTERNAL', 'No se pudo cifrar la subida', 500);
  }

  if (upload.sha256 && String(upload.sha256).toLowerCase() !== encrypted.sha256) {
    try { await storage.removeBlob(ctx.config, uid, version); } catch { /* nada que limpiar */ }
    throw new util.ApiError('BAD_REQUEST', 'El sha256 no coincide con el contenido recibido');
  }

  const now = dbMod.nowMs();
  let txResult;
  try {
    txResult = dbMod.tx(db, () => {
      let fileId;
      let prevSize = 0;
      if (target) {
        const fresh = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(target.id, user.id);
        if (!fresh) throw new util.ApiError('NOT_FOUND', 'El archivo original ya no existe', 404);
        if (fresh.state !== ACTIVE) throw new util.ApiError('CONFLICT', 'El archivo ya no esta activo', 409);
        if (upload.base_version !== null && Number(upload.base_version) !== Number(fresh.version)) {
          throw conflictServerFile('El archivo cambio en el servidor', fresh);
        }
        prevSize = Number(fresh.size) || 0;
        db.prepare(
          `UPDATE files SET folder_id = ?, name_enc = ?, name_hash = ?, size = ?, mime = ?, sha256 = ?,
             version = ?, dek_wrapped = ?, state = ?, updated_at = ?, deleted_at = NULL WHERE id = ?`
        ).run(upload.folder_id, upload.name_enc, upload.name_hash, Number(upload.size), upload.mime,
          encrypted.sha256, version, wrapped, ACTIVE, now, fresh.id);
        fileId = fresh.id;
      } else {
        const info = db.prepare(
          `INSERT INTO files (uid, user_id, folder_id, name_enc, name_hash, size, mime, sha256, version,
             dek_wrapped, state, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(uid, user.id, upload.folder_id, upload.name_enc, upload.name_hash, Number(upload.size),
          upload.mime, encrypted.sha256, version, wrapped, ACTIVE, now, now);
        fileId = Number(info.lastInsertRowid);
      }
      db.prepare(
        `INSERT INTO file_versions (file_id, version, size, sha256, mime, dek_wrapped, created_at, created_by)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(fileId, version, Number(upload.size), encrypted.sha256, upload.mime, wrapped, now, user.id);
      dbMod.addUsedBytes(db, user.id, Number(upload.size) - prevSize);
      dbMod.recordChange(db, user.id, 'file', fileId, 'upsert', version);
      const removed = applyVersionRetention(db, ctx.config, fileId);
      return { fileId, removed };
    });
  } catch (err) {
    try { await storage.removeBlob(ctx.config, uid, version); } catch { /* nada que limpiar */ }
    if (err instanceof util.ApiError) throw err;
    if (/UNIQUE constraint/i.test(String(err && err.message))) {
      throw new util.ApiError('CONFLICT', 'El nombre ya existe en la carpeta', 409);
    }
    throw err;
  }

  await removeBlobsFor(ctx.config, uid, txResult.removed);
  db.prepare('DELETE FROM uploads WHERE id = ?').run(uploadId);
  try { await storage.removeUpload(ctx.config, uploadId); } catch { /* nada que limpiar */ }

  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(txResult.fileId);
  await auditLog(ctx, { action: 'file.upload', target: String(txResult.fileId) });
  return { json: { file: fileDto(row) }, status: 201 };
}

export async function cancelUpload(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const uploadId = String(params.uploadId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uploadId)) {
    throw new util.ApiError('BAD_REQUEST', 'uploadId invalido');
  }
  db.prepare('DELETE FROM uploads WHERE id = ? AND user_id = ?').run(uploadId, user.id);
  try { await storage.removeUpload(ctx.config, uploadId); } catch { /* nada que limpiar */ }
  return { noContent: true };
}

// ---------------- archivos: lectura ----------------

export async function getFile(ctx) {
  const params = ctx.params || {};
  const file = activeFileOrThrow(ctx, parseId(params.id, 'archivo'));
  return { json: { file: fileDto(file) } };
}

export async function downloadFile(ctx) {
  const params = ctx.params || {};
  const query = ctx.query || {};
  const file = activeFileOrThrow(ctx, parseId(params.id, 'archivo'));
  let versionRow = null;
  if (query.version !== undefined && query.version !== null && query.version !== '') {
    const version = parseId(query.version, 'version');
    versionRow = ctx.db.prepare('SELECT * FROM file_versions WHERE file_id = ? AND version = ?')
      .get(file.id, version);
    if (!versionRow) throw new util.ApiError('NOT_FOUND', 'Version no encontrada', 404);
  }
  return buildFileStream(ctx, { file, versionRow, inline: false });
}

// Tipos que se pueden servir INLINE. Allowlist cerrada a proposito: NUNCA HTML ni
// SVG (podrian ejecutar scripts en nuestro origen). Todo lo demas se descarga.
const PREVIEW_INLINE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'text/plain', 'text/markdown', 'text/csv', 'application/json',
  'application/pdf',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/ogg',
  'audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/wav', 'audio/x-wav',
  'audio/flac', 'audio/aac', 'audio/webm'
]);

const PREVIEW_ALLOWED = (mime) => {
  const base = String(mime || '').toLowerCase().split(';')[0].trim();
  return PREVIEW_INLINE_TYPES.has(base);
};

export async function previewFile(ctx) {
  const params = ctx.params || {};
  const file = activeFileOrThrow(ctx, parseId(params.id, 'archivo'));
  if (!PREVIEW_ALLOWED(file.mime)) {
    throw new util.ApiError('BAD_REQUEST', 'Este tipo de archivo no se puede previsualizar', 415);
  }
  const result = buildFileStream(ctx, { file, versionRow: null, inline: true });
  const base = String(file.mime || '').toLowerCase().split(';')[0].trim();
  // El visor de PDF integrado del navegador vive en un <iframe> del panel: permitir
  // SOLO el mismo origen. No se elimina el nosniff y el CSP sigue sin permitir recursos.
  if (base === 'application/pdf') {
    result.headers['X-Frame-Options'] = 'SAMEORIGIN';
    result.headers['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'self'";
  }
  return result;
}

// ---------------- vista previa de documentos Office -------------------------

const OFFICE_PREVIEW_EXTENSIONS = new Set([
  'doc', 'docx', 'docm', 'dot', 'dotx', 'rtf', 'odt',
  'xls', 'xlsx', 'xlsm', 'xlsb', 'ods',
  'ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'odp'
]);
const OFFICE_PREVIEW_MAX_BYTES = 150 * 1024 * 1024;
const OFFICE_PREVIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const OFFICE_PREVIEW_CACHE_MAX_ENTRIES = 24;
const OFFICE_PREVIEW_CACHE_MAX_ITEM = 32 * 1024 * 1024;
const officePreviewCache = new Map();
let officePreviewCacheBytes = 0;

function officePreviewCacheKey(file) {
  return String(file.uid) + ':' + String(file.version);
}

function getOfficePreviewFromCache(key) {
  const hit = officePreviewCache.get(key);
  if (!hit) return null;
  officePreviewCache.delete(key);
  officePreviewCache.set(key, hit);
  return hit;
}

function putOfficePreviewInCache(key, buffer) {
  if (!buffer || !buffer.length || buffer.length > OFFICE_PREVIEW_CACHE_MAX_ITEM) return;
  const previous = officePreviewCache.get(key);
  if (previous) {
    officePreviewCache.delete(key);
    officePreviewCacheBytes -= previous.length;
  }
  while (
    officePreviewCache.size > 0 &&
    (officePreviewCache.size >= OFFICE_PREVIEW_CACHE_MAX_ENTRIES ||
      officePreviewCacheBytes + buffer.length > OFFICE_PREVIEW_CACHE_MAX_BYTES)
  ) {
    const oldestKey = officePreviewCache.keys().next().value;
    const oldest = officePreviewCache.get(oldestKey);
    officePreviewCache.delete(oldestKey);
    officePreviewCacheBytes -= oldest.length;
  }
  officePreviewCache.set(key, buffer);
  officePreviewCacheBytes += buffer.length;
}

function officePdfResult(stream, size) {
  return {
    stream,
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="vista-previa.pdf"',
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'"
    }
  };
}
const CONVERT_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'convertir-a-pdf.ps1');
const POWERSHELL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
let officeConversionChain = Promise.resolve();

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function officePreviewPage(message) {
  return '<!doctype html><html lang="es"><head><meta charset="utf-8">' +
    '<title>Vista previa no disponible</title></head><body>' +
    '<h1>Vista previa no disponible</h1><p>' + escapeHtml(message) + '</p></body></html>';
}

function officePreviewError(message) {
  return {
    status: 415,
    text: officePreviewPage(message),
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'"
    }
  };
}

export function officeConverterAvailable() {
  return !!findOfficeConverter();
}

function findOfficeConverter() {
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  for (const base of bases) {
    if (existsSync(path.join(base, 'LibreOffice', 'program', 'soffice.exe'))) return { kind: 'libreoffice' };
  }
  for (const base of bases) {
    for (const version of ['Office16', 'Office15', 'Office14']) {
      for (const exe of ['WINWORD.EXE', 'EXCEL.EXE', 'POWERPNT.EXE']) {
        if (existsSync(path.join(base, 'Microsoft Office', 'root', version, exe))) return { kind: 'office' };
      }
    }
  }
  return null;
}

function runOfficeConversion(inputPath, outputPath) {
  const task = () => new Promise((resolve, reject) => {
    execFile(
      POWERSHELL_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CONVERT_SCRIPT, '-In', inputPath, '-Out', outputPath],
      { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim() || err.message;
          reject(new Error(detail));
          return;
        }
        resolve();
      }
    );
  });
  const next = officeConversionChain.then(task, task);
  officeConversionChain = next.catch(() => {});
  return next;
}

export async function previewOfficePdf(ctx) {
  const params = ctx.params || {};
  const file = activeFileOrThrow(ctx, parseId(params.id, 'archivo'));
  const name = decryptName(file.name_enc);
  const extension = path.extname(name).slice(1).toLowerCase();
  if (!OFFICE_PREVIEW_EXTENSIONS.has(extension)) {
    throw new util.ApiError('BAD_REQUEST', 'Este tipo de archivo no tiene vista previa de Office', 415);
  }
  if (ctx.query && String(ctx.query.check) === '1') {
    return { json: { available: !!findOfficeConverter(), extension } };
  }
  if (Number(file.size) > OFFICE_PREVIEW_MAX_BYTES) {
    return officePreviewError('El archivo es demasiado grande para generar la vista previa (máximo 150 MB). Descárgalo para abrirlo.');
  }
  if (!findOfficeConverter()) {
    return officePreviewError('El servidor no tiene Microsoft Office ni LibreOffice instalados, así que no puede generar la vista previa. Descarga el archivo para abrirlo.');
  }
  const cacheKey = officePreviewCacheKey(file);
  const cached = getOfficePreviewFromCache(cacheKey);
  if (cached) {
    return officePdfResult(Readable.from([cached]), cached.length);
  }
  const tmpDir = await mkdtemp(path.join(ctx.config.paths.tmp, 'preview-'));
  const inputPath = path.join(tmpDir, 'entrada.' + extension);
  const outputPath = path.join(tmpDir, 'salida.pdf');
  try {
    const decrypted = buildFileStream(ctx, { file, versionRow: null, inline: false });
    await pipeline(decrypted.stream, createWriteStream(inputPath));
    await runOfficeConversion(inputPath, outputPath);
    const info = await stat(outputPath);
    if (!info.size) throw new Error('PDF vacio');
    if (info.size <= OFFICE_PREVIEW_CACHE_MAX_ITEM) {
      const buffer = await readFile(outputPath);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      putOfficePreviewInCache(cacheKey, buffer);
      return officePdfResult(Readable.from([buffer]), buffer.length);
    }
    const stream = createReadStream(outputPath);
    const cleanup = () => { rm(tmpDir, { recursive: true, force: true }).catch(() => {}); };
    stream.once('close', cleanup);
    stream.once('error', cleanup);
    return officePdfResult(stream, info.size);
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    console.error('[preview-office] ' + (err && err.message ? err.message : String(err)));
    return officePreviewError('No se pudo generar la vista previa del documento. Comprueba que Microsoft Office o LibreOffice estén instalados y que el archivo no esté dañado.');
  }
}

// ---------------- archivos: mutaciones ----------------

export async function bulkRename(ctx) {
  const { db } = ctx;
  const body = ctx.body || {};
  const rawItems = Array.isArray(body.items) ? body.items : null;
  if (!rawItems || rawItems.length === 0) {
    throw new util.ApiError('BAD_REQUEST', 'Indica al menos un archivo para renombrar', 400);
  }
  if (rawItems.length > 200) {
    throw new util.ApiError('BAD_REQUEST', 'Maximo 200 archivos por operacion', 400);
  }
  const user = currentUser(ctx);
  const planned = [];
  const requestedIds = new Set();
  const batchNames = new Set();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') {
      throw new util.ApiError('BAD_REQUEST', 'Elemento de renombrado invalido', 400);
    }
    const fileId = parseId(raw.id, 'archivo');
    if (requestedIds.has(fileId)) {
      throw new util.ApiError('BAD_REQUEST', 'Un archivo aparece repetido en la operacion', 400);
    }
    requestedIds.add(fileId);
    const name = util.validateName(raw.name);
    const row = activeFileOrThrow(ctx, fileId);
    const nameHash = crypto.hashName(name);
    const folderKey = row.folder_id === null ? 'root' : String(row.folder_id);
    const batchKey = folderKey + '|' + nameHash;
    if (batchNames.has(batchKey)) {
      throw new util.ApiError('CONFLICT', 'Dos archivos quedarian con el mismo nombre', 409);
    }
    batchNames.add(batchKey);
    const collision = findActiveFileByName(db, user.id, row.folder_id, nameHash, fileId);
    if (collision) {
      throw conflictServerFile('Ya existe un archivo con ese nombre en la carpeta', collision);
    }
    const currentName = decryptName(row.name_enc);
    if (name !== currentName) {
      planned.push({ row, name, nameHash });
    }
  }

  if (planned.length) {
    const now = dbMod.nowMs();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const update of planned) {
        db.prepare('UPDATE files SET name_enc = ?, name_hash = ?, updated_at = ? WHERE id = ?')
          .run(crypto.encryptMeta(update.name), update.nameHash, now, update.row.id);
        dbMod.recordChange(db, user.id, 'file', update.row.id, 'upsert', Number(update.row.version));
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* transaccion ya revertida */ }
      throw err;
    }
    await auditLog(ctx, { action: 'file.bulk_rename', target: String(planned.length) });
  }

  const files = [];
  for (const fileId of requestedIds) {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (row) files.push(fileDto(row));
  }
  return { json: { files } };
}

export async function updateFile(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const body = ctx.body || {};
  const user = currentUser(ctx);
  const fileId = parseId(params.id, 'archivo');
  const row = activeFileOrThrow(ctx, fileId);

  let name = decryptName(row.name_enc);
  let nameHash = row.name_hash;
  let folderId = row.folder_id;
  if (hasOwn(body, 'name')) {
    name = util.validateName(body.name);
    nameHash = crypto.hashName(name);
  }
  if (hasOwn(body, 'folderId')) {
    folderId = normalizeFolderId(body.folderId);
    if (folderId !== null) activeFolderOrThrow(ctx, folderId);
  }
  if (findActiveFileByName(db, user.id, folderId, nameHash, fileId)) {
    throw new util.ApiError('CONFLICT', 'Ya existe un archivo con ese nombre en el destino', 409);
  }
  db.prepare('UPDATE files SET name_enc = ?, name_hash = ?, folder_id = ?, updated_at = ? WHERE id = ?')
    .run(crypto.encryptMeta(name), nameHash, folderId, dbMod.nowMs(), fileId);
  dbMod.recordChange(db, user.id, 'file', fileId, 'upsert', Number(row.version));
  await auditLog(ctx, { action: 'file.update', target: String(fileId) });
  const fresh = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  return { json: { file: fileDto(fresh) } };
}

export async function deleteFile(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const fileId = parseId(params.id, 'archivo');
  const row = activeFileOrThrow(ctx, fileId);
  const now = dbMod.nowMs();
  dbMod.tx(db, () => {
    db.prepare('UPDATE files SET state = ?, deleted_at = ?, updated_at = ? WHERE id = ?')
      .run(DELETED, now, now, fileId);
    dbMod.addUsedBytes(db, user.id, -(Number(row.size) || 0));
    dbMod.recordChange(db, user.id, 'file', fileId, 'delete', null);
  });
  await auditLog(ctx, { action: 'file.delete', target: String(fileId) });
  return { noContent: true };
}

export async function listVersions(ctx) {
  const params = ctx.params || {};
  const file = activeFileOrThrow(ctx, parseId(params.id, 'archivo'));
  const rows = ctx.db.prepare('SELECT * FROM file_versions WHERE file_id = ? ORDER BY version DESC').all(file.id);
  return {
    json: {
      versions: rows.map((row) => ({
        version: row.version,
        size: row.size,
        sha256: row.sha256,
        createdAt: row.created_at,
        current: Number(row.version) === Number(file.version)
      }))
    }
  };
}

export async function restoreVersion(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const fileId = parseId(params.id, 'archivo');
  const file = activeFileOrThrow(ctx, fileId);
  const version = parseId(params.version, 'version');
  const versionRow = db.prepare('SELECT * FROM file_versions WHERE file_id = ? AND version = ?').get(fileId, version);
  if (!versionRow) throw new util.ApiError('NOT_FOUND', 'Version no encontrada', 404);
  if (Number(versionRow.version) === Number(file.version)) {
    return { json: { file: fileDto(file) } };
  }

  const chunkSize = chunkSizeOf(ctx.config);
  const totalChunks = chunkCount(versionRow.size, chunkSize);
  const oldBlob = storage.blobPath(ctx.config, file.uid, versionRow.version);
  if (!existsSync(oldBlob)) throw new util.ApiError('NOT_FOUND', 'Contenido de la version no disponible', 404);
  const newVersion = Number(file.version) + 1;
  const newPath = storage.blobPath(ctx.config, file.uid, newVersion);
  const tmpPath = `${newPath}.${util.randomId(6)}.tmp`;
  const dek = crypto.generateDek();
  const wrapped = crypto.wrapDek(dek);
  try {
    await pipeline(
      createReadStream(oldBlob),
      crypto.createDecryptTransform({
        dek: crypto.unwrapDek(versionRow.dek_wrapped),
        uid: file.uid,
        version: versionRow.version,
        totalChunks,
        chunkSize
      }),
      crypto.createEncryptTransform({
        dek,
        uid: file.uid,
        version: newVersion,
        totalChunks,
        chunkSize
      }),
      createWriteStream(tmpPath)
    );
    renameSync(tmpPath, newPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* nada que limpiar */ }
    try { await storage.removeBlob(ctx.config, file.uid, newVersion); } catch { /* nada que limpiar */ }
    throw new util.ApiError('INTERNAL', 'No se pudo restaurar la version', 500);
  }

  const now = dbMod.nowMs();
  let removed = [];
  try {
    removed = dbMod.tx(db, () => {
      db.prepare(
        `INSERT INTO file_versions (file_id, version, size, sha256, mime, dek_wrapped, created_at, created_by)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(fileId, newVersion, versionRow.size, versionRow.sha256, versionRow.mime, wrapped, now, user.id);
      db.prepare(
        'UPDATE files SET version = ?, size = ?, mime = ?, sha256 = ?, dek_wrapped = ?, updated_at = ? WHERE id = ?'
      ).run(newVersion, versionRow.size, versionRow.mime, versionRow.sha256, wrapped, now, fileId);
      dbMod.addUsedBytes(db, user.id, (Number(versionRow.size) || 0) - (Number(file.size) || 0));
      dbMod.recordChange(db, user.id, 'file', fileId, 'upsert', newVersion);
      return applyVersionRetention(db, ctx.config, fileId);
    });
  } catch (err) {
    try { await storage.removeBlob(ctx.config, file.uid, newVersion); } catch { /* nada que limpiar */ }
    throw err;
  }
  await removeBlobsFor(ctx.config, file.uid, removed);
  await auditLog(ctx, { action: 'file.restoreVersion', target: String(fileId) });
  const fresh = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  return { json: { file: fileDto(fresh) } };
}

// ---------------- papelera ----------------

function restoreAncestors(ctx, folderId) {
  const { db } = ctx;
  const user = currentUser(ctx);
  let node = folderId;
  let guard = 0;
  while (node !== null && node !== undefined && guard++ < 1000) {
    const folder = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(node, user.id);
    if (!folder) break;
    if (folder.state === DELETED) {
      if (findActiveFolderByName(db, user.id, folder.parent_id, folder.name_hash, folder.id)) {
        throw new util.ApiError('CONFLICT', 'Ya existe una carpeta con ese nombre en el destino', 409);
      }
      db.prepare('UPDATE folders SET state = ?, deleted_at = NULL, updated_at = ? WHERE id = ?')
        .run(ACTIVE, dbMod.nowMs(), folder.id);
      dbMod.recordChange(db, user.id, 'folder', folder.id, 'upsert', null);
    }
    node = folder.parent_id;
  }
}

export async function listTrash(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const files = db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? ORDER BY deleted_at DESC, id DESC')
    .all(user.id, DELETED);
  const folders = db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? ORDER BY deleted_at DESC, id DESC')
    .all(user.id, DELETED);
  const items = [];
  for (const row of folders) {
    items.push({
      kind: 'folder',
      id: row.id,
      name: decryptName(row.name_enc),
      size: null,
      deletedAt: row.deleted_at
    });
  }
  for (const row of files) {
    items.push({
      kind: 'file',
      id: row.id,
      name: decryptName(row.name_enc),
      size: row.size,
      deletedAt: row.deleted_at
    });
  }
  items.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
  return { json: { items } };
}

export async function restoreTrash(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const kind = String(params.kind || '');
  const id = parseId(params.id, 'elemento');
  if (kind !== 'file' && kind !== 'folder') {
    throw new util.ApiError('BAD_REQUEST', 'kind debe ser file o folder');
  }

  if (kind === 'file') {
    const row = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!row || row.state !== DELETED) throw new util.ApiError('NOT_FOUND', 'Archivo no encontrado en la papelera', 404);
    dbMod.tx(db, () => {
      restoreAncestors(ctx, row.folder_id);
      if (findActiveFileByName(db, user.id, row.folder_id, row.name_hash, row.id)) {
        throw new util.ApiError('CONFLICT', 'Ya existe un archivo con ese nombre en el destino', 409);
      }
      db.prepare('UPDATE files SET state = ?, deleted_at = NULL, updated_at = ? WHERE id = ?')
        .run(ACTIVE, dbMod.nowMs(), row.id);
      dbMod.addUsedBytes(db, user.id, Number(row.size) || 0);
      dbMod.recordChange(db, user.id, 'file', row.id, 'upsert', Number(row.version));
    });
  } else {
    const row = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!row || row.state !== DELETED) throw new util.ApiError('NOT_FOUND', 'Carpeta no encontrada en la papelera', 404);
    dbMod.tx(db, () => {
      restoreAncestors(ctx, row.parent_id);
      if (findActiveFolderByName(db, user.id, row.parent_id, row.name_hash, row.id)) {
        throw new util.ApiError('CONFLICT', 'Ya existe una carpeta con ese nombre en el destino', 409);
      }
      db.prepare('UPDATE folders SET state = ?, deleted_at = NULL, updated_at = ? WHERE id = ?')
        .run(ACTIVE, dbMod.nowMs(), row.id);
      dbMod.recordChange(db, user.id, 'folder', row.id, 'upsert', null);
    });
  }
  await auditLog(ctx, { action: 'trash.restore', target: `${kind}:${id}` });
  return { noContent: true };
}

async function purgeFileRows(ctx, files) {
  const { db } = ctx;
  const user = currentUser(ctx);
  if (!files.length) return;
  const fileIds = files.map((row) => row.id);
  const versions = versionRowsForFiles(db, fileIds);
  let activeBytes = 0;
  for (const row of files) {
    if (row.state === ACTIVE) activeBytes += Number(row.size) || 0;
  }
  dbMod.tx(db, () => {
    runIn(db, 'DELETE FROM files WHERE user_id = ? AND id', '', [user.id], fileIds);
    if (activeBytes > 0) dbMod.addUsedBytes(db, user.id, -activeBytes);
  });
  for (const row of files) {
    const removed = versions.filter((version) => version.file_id === row.id).map((version) => version.version);
    await removeBlobsFor(ctx.config, row.uid, removed);
  }
}

export async function purgeTrash(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const kind = String(params.kind || '');
  const id = parseId(params.id, 'elemento');
  if (kind === 'file') {
    const row = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!row) throw new util.ApiError('NOT_FOUND', 'Archivo no encontrado', 404);
    if (row.state !== DELETED) {
      throw new util.ApiError('BAD_REQUEST', 'Solo se pueden purgar elementos de la papelera', 400);
    }
    await purgeFileRows(ctx, [row]);
  } else if (kind === 'folder') {
    const row = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!row) throw new util.ApiError('NOT_FOUND', 'Carpeta no encontrada', 404);
    if (row.state !== DELETED) {
      throw new util.ApiError('BAD_REQUEST', 'Solo se pueden purgar elementos de la papelera', 400);
    }
    const folderIds = folderSubtreeIds(db, user.id, id);
    const files = selectIn(db, 'SELECT * FROM files WHERE user_id = ? AND folder_id', '', [user.id], folderIds);
    if (files.some((file) => file.state === ACTIVE)) {
      throw new util.ApiError('CONFLICT', 'La carpeta contiene archivos activos: restaure lo necesario antes de purgarla', 409);
    }
    const versions = versionRowsForFiles(db, files.map((file) => file.id));
    let activeBytes = 0;
    for (const file of files) {
      if (file.state === ACTIVE) activeBytes += Number(file.size) || 0;
    }
    dbMod.tx(db, () => {
      runIn(db, 'DELETE FROM folders WHERE user_id = ? AND id', '', [user.id], folderIds);
      if (activeBytes > 0) dbMod.addUsedBytes(db, user.id, -activeBytes);
    });
    for (const file of files) {
      const removed = versions.filter((version) => version.file_id === file.id).map((version) => version.version);
      await removeBlobsFor(ctx.config, file.uid, removed);
    }
  } else {
    throw new util.ApiError('BAD_REQUEST', 'kind debe ser file o folder');
  }
  await auditLog(ctx, { action: 'trash.purge', target: `${kind}:${id}` });
  return { noContent: true };
}

export async function emptyTrash(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const deletedFiles = db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ?').all(user.id, DELETED);
  const folderIds = db.prepare(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM folders WHERE user_id = ? AND state = ?
       UNION
       SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
     ) SELECT id FROM sub`
  ).all(user.id, DELETED).map((row) => row.id);
  const nestedFiles = folderIds.length
    ? selectIn(db, 'SELECT * FROM files WHERE user_id = ? AND folder_id', '', [user.id], folderIds)
    : [];
  const seen = new Set();
  const files = [];
  for (const row of [...deletedFiles, ...nestedFiles]) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      files.push(row);
    }
  }
  const versions = versionRowsForFiles(db, files.map((row) => row.id));
  let activeBytes = 0;
  for (const row of files) {
    if (row.state === ACTIVE) activeBytes += Number(row.size) || 0;
  }
  dbMod.tx(db, () => {
    if (files.length) runIn(db, 'DELETE FROM files WHERE user_id = ? AND id', '', [user.id], files.map((row) => row.id));
    db.prepare('DELETE FROM folders WHERE user_id = ? AND state = ?').run(user.id, DELETED);
    if (activeBytes > 0) dbMod.addUsedBytes(db, user.id, -activeBytes);
  });
  for (const row of files) {
    const removed = versions.filter((version) => version.file_id === row.id).map((version) => version.version);
    await removeBlobsFor(ctx.config, row.uid, removed);
  }
  await auditLog(ctx, { action: 'trash.empty' });
  return { noContent: true };
}

// ---------------- busqueda y sincronizacion ----------------

export async function searchFiles(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const query = ctx.query || {};
  const needle = String(query.q === undefined || query.q === null ? '' : query.q).trim().toLowerCase();
  if (!needle) return { json: { items: [] } };
  const items = [];
  const files = db.prepare('SELECT * FROM files WHERE user_id = ? AND state = ? ORDER BY id').all(user.id, ACTIVE);
  for (const row of files) {
    if (items.length >= MAX_SEARCH) break;
    const name = decryptName(row.name_enc);
    if (name.toLowerCase().includes(needle)) items.push({ kind: 'file', ...fileDto(row) });
  }
  const folders = db.prepare('SELECT * FROM folders WHERE user_id = ? AND state = ? ORDER BY id').all(user.id, ACTIVE);
  for (const row of folders) {
    if (items.length >= MAX_SEARCH) break;
    const name = decryptName(row.name_enc);
    if (name.toLowerCase().includes(needle)) items.push({ kind: 'folder', ...folderDto(row) });
  }
  return { json: { items } };
}

export async function syncChanges(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const query = ctx.query || {};
  let since = 0;
  if (query.since !== undefined && query.since !== null && query.since !== '') {
    const parsed = Number(query.since);
    if (!Number.isInteger(parsed) || parsed < 0) throw new util.ApiError('BAD_REQUEST', 'since invalido');
    since = parsed;
  }
  const limit = util.clampInt(query.limit, 1, 1000, 500);
  const rows = db.prepare('SELECT * FROM changes WHERE user_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    .all(user.id, since, limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  const fileStmt = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?');
  const folderStmt = db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?');
  const changes = page.map((change) => {
    let name = null;
    let parentId = null;
    let size = null;
    let mime = null;
    let sha256 = null;
    let version = null;
    let updatedAt = null;
    let action = change.action === 'delete' ? 'delete' : 'upsert';
    if (change.kind === 'file') {
      const row = fileStmt.get(change.entity_id, user.id);
      if (row) {
        name = decryptName(row.name_enc);
        parentId = row.folder_id;
        size = row.size;
        mime = row.mime;
        sha256 = row.sha256;
        version = row.version;
        updatedAt = row.updated_at;
      } else {
        action = 'delete';
      }
    } else if (change.kind === 'folder') {
      const row = folderStmt.get(change.entity_id, user.id);
      if (row) {
        name = decryptName(row.name_enc);
        parentId = row.parent_id;
        updatedAt = row.updated_at;
      } else {
        action = 'delete';
      }
    }
    return {
      seq: change.seq,
      kind: change.kind,
      action,
      id: change.entity_id,
      name,
      parentId,
      size,
      mime,
      sha256,
      version,
      updatedAt
    };
  });
  const cursor = page.length ? Number(page[page.length - 1].seq) : since;
  return { json: { cursor, hasMore, changes } };
}
