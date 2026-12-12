#!/usr/bin/env node
// tests/sync.test.js
// Pruebas del agente de sincronización (sync/sync-agent.js) con un servidor
// HTTP de prueba mínimo, en memoria, que implementa los endpoints del contrato.
//
// Ejecutar:
//   <node> --test tests/sync.test.js
//
// No usa red externa, no arranca el servidor real y limpia los directorios
// temporales al terminar cada prueba.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  scanLocal,
  scanLocalTree,
  syncOnce,
  conflictNameFor,
  isExcluded,
  loadState,
  loadSession,
  DEFAULT_EXCLUDES
} from '../sync/sync-agent.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'token-de-prueba-0123456789';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

// ---------------------------------------------------------------------------
// Servidor HTTP de prueba (en memoria)
// ---------------------------------------------------------------------------

function sendJson(res, status, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extraHeaders
  });
  res.end(body);
}

function sendBuffer(res, status, buffer, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': buffer.length,
    ...extraHeaders
  });
  res.end(buffer);
}

function sendEmpty(res, status) {
  res.writeHead(status);
  res.end();
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Servidor de prueba que imita la API del contrato. */
async function createFakeServer() {
  const db = {
    nextFolderId: 1,
    nextFileId: 1,
    nextSeq: 1,
    nextUploadId: 1,
    folders: new Map(),
    files: new Map(),
    uploads: new Map(),
    changes: []
  };

  function record(kind, action, extra) {
    db.changes.push({ seq: db.nextSeq, kind, action, ...extra });
    db.nextSeq += 1;
  }

  function folderItem(folder) {
    return {
      kind: 'folder',
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId ?? null,
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt
    };
  }

  function fileItem(file) {
    return {
      kind: 'file',
      id: file.id,
      name: file.name,
      size: file.size,
      mime: file.mime || null,
      sha256: file.sha256,
      version: file.version,
      folderId: file.folderId ?? null,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt
    };
  }

  function fileChange(file) {
    return {
      id: file.id,
      name: file.name,
      parentId: file.folderId ?? null,
      size: file.size,
      mime: file.mime || null,
      sha256: file.sha256,
      version: file.version,
      updatedAt: file.updatedAt
    };
  }

  function folderChange(folder) {
    return {
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId ?? null,
      updatedAt: folder.updatedAt
    };
  }

  function activeFile(name, folderId, excludeId) {
    for (const file of db.files.values()) {
      if (file.deleted) continue;
      if (excludeId !== null && excludeId !== undefined && file.id === Number(excludeId)) continue;
      if (file.name === name && (file.folderId ?? null) === (folderId ?? null)) return file;
    }
    return null;
  }

  function folderPathOf(folderId) {
    if (folderId === null || folderId === undefined || folderId === '') return '';
    const folder = db.folders.get(Number(folderId));
    if (!folder) return null;
    const parentPath = folderPathOf(folder.parentId);
    if (parentPath === null) return null;
    return parentPath ? `${parentPath}/${folder.name}` : folder.name;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const raw = await readRequestBody(req);
    const parseJson = () => {
      try {
        return raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch {
        return {};
      }
    };

    // --- Autenticación -----------------------------------------------------
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, version: '1.0.0', time: Date.now() });
      return;
    }
    if (pathname === '/api/auth/token' && method === 'POST') {
      const body = parseJson();
      if (body.username === 'ana' && body.password === 'ClaveSegura#2026') {
        sendJson(res, 200, {
          token: TOKEN,
          expiresAt: Date.now() + 3600 * 1000,
          user: {
            id: 1,
            username: 'ana',
            displayName: 'Ana',
            email: null,
            isAdmin: true,
            status: 'active',
            quotaBytes: 0,
            usedBytes: 0,
            totpEnabled: false,
            createdAt: Date.now()
          }
        });
      } else {
        sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Credenciales incorrectas' } });
      }
      return;
    }

    // --- Autenticación Bearer ---------------------------------------------
    const authorization = req.headers.authorization || '';
    if (authorization !== `Bearer ${TOKEN}`) {
      sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Sesión requerida' } });
      return;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      sendEmpty(res, 204);
      return;
    }

    // --- Cambios de sincronización ----------------------------------------
    if (pathname === '/api/sync/changes' && method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      const limit = Number(url.searchParams.get('limit') || 500);
      const pending = db.changes.filter((change) => change.seq > since);
      const page = pending.slice(0, limit);
      const cursor = page.length ? page[page.length - 1].seq : since;
      sendJson(res, 200, { cursor, hasMore: pending.length > page.length, changes: page });
      return;
    }

    // --- Listado de carpeta ----------------------------------------------
    if (pathname === '/api/files' && method === 'GET') {
      const rawFolderId = url.searchParams.get('folderId');
      const folderId = rawFolderId === null || rawFolderId === '' ? null : Number(rawFolderId);
      if (folderId !== null && !db.folders.has(folderId)) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Carpeta no encontrada' } });
        return;
      }
      const folders = [...db.folders.values()]
        .filter((folder) => !folder.deleted && (folder.parentId ?? null) === folderId)
        .map(folderItem);
      const files = [...db.files.values()]
        .filter((file) => !file.deleted && (file.folderId ?? null) === folderId)
        .map(fileItem);
      const folder = folderId === null ? null : folderItem(db.folders.get(folderId));
      const breadcrumb = [];
      let current = folderId;
      while (current !== null && current !== undefined && db.folders.has(current)) {
        const item = db.folders.get(current);
        breadcrumb.unshift({ id: item.id, name: item.name });
        current = item.parentId ?? null;
      }
      sendJson(res, 200, { folder, breadcrumb, items: [...folders, ...files], quota: { used: 0, quota: 0 } });
      return;
    }

    // --- Crear carpeta ----------------------------------------------------
    if (pathname === '/api/files/folders' && method === 'POST') {
      const body = parseJson();
      const parentId = body.parentId === undefined || body.parentId === null ? null : Number(body.parentId);
      const name = String(body.name || '');
      if (!name) {
        sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'Nombre requerido' } });
        return;
      }
      for (const folder of db.folders.values()) {
        if (folder.deleted) continue;
        if (folder.name === name && (folder.parentId ?? null) === parentId) {
          sendJson(res, 409, {
            error: { code: 'CONFLICT', message: 'Ya existe una carpeta con ese nombre' },
            folder: folderItem(folder)
          });
          return;
        }
      }
      const now = Date.now();
      const folder = { id: db.nextFolderId, name, parentId, createdAt: now, updatedAt: now, deleted: false };
      db.nextFolderId += 1;
      db.folders.set(folder.id, folder);
      record('folder', 'upsert', folderChange(folder));
      sendJson(res, 201, { folder: folderItem(folder) });
      return;
    }

    // --- Iniciar subida ---------------------------------------------------
    if (pathname === '/api/files/upload/init' && method === 'POST') {
      const body = parseJson();
      const name = String(body.name || '');
      const folderId = body.folderId === undefined || body.folderId === null ? null : Number(body.folderId);
      const fileId = body.fileId === undefined || body.fileId === null ? null : Number(body.fileId);
      if (fileId !== null) {
        const existing = db.files.get(fileId);
        if (!existing || existing.deleted) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Archivo no encontrado' } });
          return;
        }
      }
      const clash = activeFile(name, folderId, fileId);
      if (clash) {
        sendJson(res, 409, {
          error: { code: 'CONFLICT', message: 'Ya existe un archivo con ese nombre' },
          serverFile: fileItem(clash)
        });
        return;
      }
      const chunkSize = 1024 * 1024;
      const size = Number(body.size) || 0;
      const upload = {
        id: `up${db.nextUploadId}`,
        name,
        folderId,
        fileId,
        baseVersion: body.baseVersion === undefined || body.baseVersion === null ? null : Number(body.baseVersion),
        size,
        mime: body.mime || null,
        sha256: body.sha256 ? String(body.sha256).toLowerCase() : null,
        chunkSize,
        totalChunks: Math.max(1, Math.ceil(size / chunkSize)),
        chunks: []
      };
      db.nextUploadId += 1;
      db.uploads.set(upload.id, upload);
      sendJson(res, 201, {
        uploadId: upload.id,
        chunkSize: upload.chunkSize,
        totalChunks: upload.totalChunks,
        nextChunk: 0
      });
      return;
    }

    // --- Subir trozo ------------------------------------------------------
    const chunkMatch = /^\/api\/files\/upload\/([^/]+)\/chunks\/(\d+)$/.exec(pathname);
    if (chunkMatch && method === 'PUT') {
      const upload = db.uploads.get(chunkMatch[1]);
      if (!upload) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Subida no encontrada' } });
        return;
      }
      const index = Number(chunkMatch[2]);
      upload.chunks[index] = raw;
      const received = upload.chunks.map((chunk, position) => (chunk ? position : -1)).filter((value) => value >= 0);
      sendJson(res, 200, { received, complete: received.length === upload.totalChunks });
      return;
    }

    // --- Completar subida -------------------------------------------------
    const completeMatch = /^\/api\/files\/upload\/([^/]+)\/complete$/.exec(pathname);
    if (completeMatch && method === 'POST') {
      const upload = db.uploads.get(completeMatch[1]);
      if (!upload) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Subida no encontrada' } });
        return;
      }
      const data = Buffer.concat(upload.chunks.filter((chunk) => Buffer.isBuffer(chunk)));
      if (data.length !== upload.size) {
        sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'Tamaño no coincide' } });
        return;
      }
      const digest = sha256(data);
      if (upload.sha256 && digest !== upload.sha256) {
        sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'sha256 no coincide' } });
        return;
      }
      db.lastUploadChunks = upload.chunks.filter((chunk) => Buffer.isBuffer(chunk)).length;
      let file;
      if (upload.fileId !== null) {
        file = db.files.get(upload.fileId);
        if (!file || file.deleted) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Archivo no encontrado' } });
          return;
        }
        if (upload.baseVersion !== null && upload.baseVersion !== file.version) {
          sendJson(res, 409, {
            error: { code: 'CONFLICT', message: 'La versión del servidor cambió' },
            serverFile: fileItem(file)
          });
          return;
        }
        file.version += 1;
        file.data = data;
        file.size = data.length;
        file.sha256 = digest;
        file.updatedAt = Date.now();
        if (upload.mime) file.mime = upload.mime;
      } else {
        const now = Date.now();
        file = {
          id: db.nextFileId,
          name: upload.name,
          folderId: upload.folderId,
          size: data.length,
          mime: upload.mime || null,
          sha256: digest,
          version: 1,
          data,
          createdAt: now,
          updatedAt: now,
          deleted: false
        };
        db.nextFileId += 1;
        db.files.set(file.id, file);
      }
      db.uploads.delete(upload.id);
      record('file', 'upsert', fileChange(file));
      sendJson(res, 201, { file: fileItem(file) });
      return;
    }

    // --- Descargar --------------------------------------------------------
    const downloadMatch = /^\/api\/files\/(\d+)\/download$/.exec(pathname);
    if (downloadMatch && method === 'GET') {
      const file = db.files.get(Number(downloadMatch[1]));
      if (!file || file.deleted) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Archivo no encontrado' } });
        return;
      }
      sendBuffer(res, 200, file.data, { 'X-NP-SHA256': file.sha256 });
      return;
    }

    // --- Borrar archivo ---------------------------------------------------
    const fileMatch = /^\/api\/files\/(\d+)$/.exec(pathname);
    if (fileMatch && method === 'DELETE') {
      const file = db.files.get(Number(fileMatch[1]));
      if (!file || file.deleted) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Archivo no encontrado' } });
        return;
      }
      file.deleted = true;
      file.updatedAt = Date.now();
      record('file', 'delete', fileChange(file));
      sendEmpty(res, 204);
      return;
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Ruta no implementada: ${method} ${pathname}` } });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        sendJson(res, 500, { error: { code: 'INTERNAL', message: err && err.message ? err.message : String(err) } });
      } catch {
        /* la respuesta ya se envió */
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const api = {
    db,
    token: TOKEN,
    baseUrl,
    lastSeq() {
      return db.nextSeq - 1;
    },
    getFile(id) {
      return db.files.get(Number(id)) || null;
    },
    findFileByName(name, folderId = null) {
      return activeFile(name, folderId ?? null, null);
    },
    getFolder(id) {
      return db.folders.get(Number(id)) || null;
    },
    folderByPath(folderPath) {
      for (const folder of db.folders.values()) {
        if (!folder.deleted && folderPathOf(folder.id) === folderPath) return folder;
      }
      return null;
    },
    addRemoteFile({ name, folderId = null, data, mime = null }) {
      const now = Date.now();
      const buffer = Buffer.from(data);
      const file = {
        id: db.nextFileId,
        name,
        folderId: folderId ?? null,
        size: buffer.length,
        mime,
        sha256: sha256(buffer),
        version: 1,
        data: buffer,
        createdAt: now,
        updatedAt: now,
        deleted: false
      };
      db.nextFileId += 1;
      db.files.set(file.id, file);
      record('file', 'upsert', fileChange(file));
      return file;
    },
    updateRemoteFile(id, data, mime = null) {
      const file = db.files.get(Number(id));
      if (!file) throw new Error(`No existe el archivo remoto ${id}`);
      const buffer = Buffer.from(data);
      file.data = buffer;
      file.size = buffer.length;
      file.sha256 = sha256(buffer);
      file.version += 1;
      file.updatedAt = Date.now();
      if (mime) file.mime = mime;
      record('file', 'upsert', fileChange(file));
      return file;
    },
    deleteRemoteFile(id) {
      const file = db.files.get(Number(id));
      if (!file) throw new Error(`No existe el archivo remoto ${id}`);
      file.deleted = true;
      file.updatedAt = Date.now();
      record('file', 'delete', fileChange(file));
      return file;
    },
    addRemoteFolder({ name, parentId = null }) {
      const clash = [...db.folders.values()].find(
        (folder) => !folder.deleted && folder.name === name && (folder.parentId ?? null) === (parentId ?? null)
      );
      if (clash) return clash;
      const now = Date.now();
      const folder = { id: db.nextFolderId, name, parentId: parentId ?? null, createdAt: now, updatedAt: now, deleted: false };
      db.nextFolderId += 1;
      db.folders.set(folder.id, folder);
      record('folder', 'upsert', folderChange(folder));
      return folder;
    },
    deleteRemoteFolder(id) {
      const folder = db.folders.get(Number(id));
      if (!folder) throw new Error(`No existe la carpeta remota ${id}`);
      folder.deleted = true;
      folder.updatedAt = Date.now();
      record('folder', 'delete', folderChange(folder));
      return folder;
    }
  };

  async function close() {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, baseUrl, api, close };
}

// ---------------------------------------------------------------------------
// Utilidades de las pruebas
// ---------------------------------------------------------------------------

async function writeSession(dataDir) {
  const syncDir = path.join(dataDir, 'sync');
  await fsp.mkdir(syncDir, { recursive: true });
  await fsp.writeFile(
    path.join(syncDir, 'session.json'),
    JSON.stringify({ token: TOKEN, expiresAt: Date.now() + 3600 * 1000, user: { username: 'ana' } }),
    { mode: 0o600 }
  );
}

/** Prepara dataDir + carpeta local + servidor falso y registra la limpieza. */
async function setup(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'np-sync-'));
  const dataDir = path.join(root, 'data');
  const localDir = path.join(root, 'local');
  await fsp.mkdir(path.join(dataDir, 'sync'), { recursive: true });
  await fsp.mkdir(localDir, { recursive: true });
  await writeSession(dataDir);

  const fake = await createFakeServer();
  const config = {
    dataDir,
    serverUrl: fake.baseUrl,
    localDir,
    deviceName: 'PC-PRUEBA',
    caFile: null,
    excludes: [],
    intervalSec: 60
  };

  t.after(async () => {
    await fake.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  return {
    root,
    dataDir,
    localDir,
    config,
    srv: fake.api,
    server: fake.server,
    close: fake.close,
    statePath: path.join(dataDir, 'sync', 'state.json'),
    configPath: path.join(dataDir, 'sync', 'config.json')
  };
}

async function writeLocal(env, relPath, content) {
  const abs = path.join(env.localDir, ...relPath.split('/'));
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
  const future = new Date(Date.now() + 1000);
  await fsp.utimes(abs, future, future);
  return abs;
}

function localAbs(env, relPath) {
  return path.join(env.localDir, ...relPath.split('/'));
}

async function readLocal(env, relPath) {
  return fsp.readFile(localAbs(env, relPath), 'utf8');
}

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

test('sube un archivo nuevo y crea las carpetas remotas', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'docs/hola.txt', 'hola mundo');

  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.uploaded, 1);
  const folders = [...env.srv.db.folders.values()].filter((folder) => !folder.deleted);
  assert.equal(folders.length, 1);
  assert.equal(folders[0].name, 'docs');
  const file = env.srv.findFileByName('hola.txt', folders[0].id);
  assert.ok(file, 'el archivo debe existir en el servidor');
  assert.equal(file.version, 1);
  assert.equal(file.data.toString('utf8'), 'hola mundo');
  assert.equal(file.sha256, sha256(Buffer.from('hola mundo')));

  const state = loadState(env.statePath);
  assert.ok(state.byPath['docs/hola.txt']);
  assert.equal(state.byId[String(file.id)].path, 'docs/hola.txt');
  assert.equal(state.folders[String(folders[0].id)].path, 'docs');
});

test('sube un archivo grande por trozos de 1 MiB', async (t) => {
  const env = await setup(t);
  const big = Buffer.alloc(2.5 * 1024 * 1024, 7);
  await writeLocal(env, 'grande.bin', big);

  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.uploaded, 1);
  const file = env.srv.findFileByName('grande.bin');
  assert.ok(file);
  assert.equal(file.size, big.length);
  assert.equal(file.sha256, sha256(big));
  assert.equal(env.srv.db.lastUploadChunks, 3, '2,5 MiB deben viajar en 3 trozos');
});

test('un archivo modificado genera una nueva versión remota', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'nota.txt', 'versión uno');
  await syncOnce({ config: env.config, log: silent });
  const first = env.srv.findFileByName('nota.txt');
  assert.equal(first.version, 1);

  await writeLocal(env, 'nota.txt', 'versión dos con más contenido');
  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.uploaded, 1);
  const second = env.srv.findFileByName('nota.txt');
  assert.equal(second.id, first.id, 'debe reutilizar el mismo archivo');
  assert.equal(second.version, 2);
  assert.equal(second.data.toString('utf8'), 'versión dos con más contenido');
});

test('descarga un cambio remoto y avanza el cursor', async (t) => {
  const env = await setup(t);
  const remote = env.srv.addRemoteFile({ name: 'remoto.txt', data: Buffer.from('contenido remoto') });

  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.downloaded, 1);
  assert.equal(await readLocal(env, 'remoto.txt'), 'contenido remoto');
  const state = loadState(env.statePath);
  assert.equal(state.cursor, env.srv.lastSeq());
  assert.ok(state.cursor > 0);
  assert.equal(state.byPath['remoto.txt'].fileId, remote.id);
  assert.equal(state.byId[String(remote.id)].version, 1);
});

test('borrado local → DELETE remoto (a papelera)', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'borrar.txt', 'se va a borrar');
  await syncOnce({ config: env.config, log: silent });
  const remote = env.srv.findFileByName('borrar.txt');
  assert.ok(remote);

  await fsp.rm(localAbs(env, 'borrar.txt'));
  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.deletedRemote, 1);
  assert.equal(env.srv.getFile(remote.id).deleted, true);
  const state = loadState(env.statePath);
  assert.equal(state.byPath['borrar.txt'], undefined);
});

test('conflicto simultáneo: copia local fechada y versión remota canónica', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'conflicto.txt', 'versión local inicial');
  await syncOnce({ config: env.config, log: silent });
  const remote = env.srv.findFileByName('conflicto.txt');
  assert.ok(remote);

  env.srv.updateRemoteFile(remote.id, Buffer.from('versión remota cambiada'));
  await writeLocal(env, 'conflicto.txt', 'versión local editada por el usuario');

  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.ok(summary.conflicts >= 1);
  assert.equal(await readLocal(env, 'conflicto.txt'), 'versión remota cambiada');

  const entries = await fsp.readdir(env.localDir);
  const conflictEntry = entries.find((entry) => /\(conflicto /.test(entry));
  assert.ok(conflictEntry, `debe existir una copia de conflicto; encontrado: ${entries.join(', ')}`);
  assert.match(conflictEntry, /^conflicto \(conflicto PC-PRUEBA \d{4}-\d{2}-\d{2} \d{2}-\d{2}\)\.txt$/);
  assert.equal(await readLocal(env, conflictEntry), 'versión local editada por el usuario');
  assert.ok(env.srv.findFileByName(conflictEntry), 'la copia de conflicto debe subirse como archivo nuevo');

  const again = await syncOnce({ config: env.config, log: silent });
  assert.deepEqual(again.errors, []);
  assert.equal(again.uploaded, 0);
  assert.equal(again.downloaded, 0);
  assert.equal(again.conflicts, 0);
});

test('respeta las exclusiones por defecto', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'normal.txt', 'sí se sube');
  await writeLocal(env, 'temporal.tmp', 'no se sube');
  await writeLocal(env, '~$documento.docx', 'no se sube');
  await writeLocal(env, 'node_modules/paquete/index.js', 'no se sube');
  await writeLocal(env, '.git/config', 'no se sube');

  const summary = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.uploaded, 1);
  assert.ok(env.srv.findFileByName('normal.txt'));
  assert.equal(env.srv.findFileByName('temporal.tmp'), null);
  assert.equal(env.srv.findFileByName('~$documento.docx'), null);
  assert.equal(env.srv.findFileByName('index.js'), null);
  assert.equal(env.srv.folderByPath('node_modules'), null);
  assert.equal(env.srv.folderByPath('.git'), null);
});

test('la segunda pasada sin cambios no realiza operaciones', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'idempotente.txt', 'contenido estable');
  const first = await syncOnce({ config: env.config, log: silent });
  assert.equal(first.uploaded, 1);

  const second = await syncOnce({ config: env.config, log: silent });

  assert.deepEqual(second.errors, []);
  assert.equal(second.uploaded, 0, 'no debe volver a subir');
  assert.equal(second.downloaded, 0, 'no debe descargar su propia subida');
  assert.equal(second.deletedRemote, 0);
  assert.equal(second.deletedLocal, 0);
  assert.equal(second.conflicts, 0);
});

test('--dry-run no sube ni guarda estado', async (t) => {
  const env = await setup(t);
  await writeLocal(env, 'simulado.txt', 'solo simulación');

  const summary = await syncOnce({ config: env.config, log: silent, dryRun: true });

  assert.deepEqual(summary.errors, []);
  assert.equal(summary.uploaded, 1, 'el resumen anticipa la subida');
  assert.equal(env.srv.findFileByName('simulado.txt'), null, 'no debe llegar al servidor');
  assert.equal(fs.existsSync(env.statePath), false, 'no debe persistir el estado');
  assert.equal(await readLocal(env, 'simulado.txt'), 'solo simulación');
});

test('no registra el token en el registro', async (t) => {
  const env = await setup(t);
  const lines = [];
  const collector = {
    debug: (message, fields) => lines.push(JSON.stringify({ message, fields })),
    info: (message, fields) => lines.push(JSON.stringify({ message, fields })),
    warn: (message, fields) => lines.push(JSON.stringify({ message, fields })),
    error: (message, fields) => lines.push(JSON.stringify({ message, fields }))
  };
  await writeLocal(env, 'secreto.txt', 'contenido');
  await syncOnce({ config: env.config, log: collector });
  const joined = lines.join('\n');
  assert.ok(!joined.includes(TOKEN), 'el token nunca debe aparecer en el registro');
});

test('scanLocal, exclusiones y nombre de conflicto', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'np-scan-'));
  t.after(async () => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
  await fsp.writeFile(path.join(dir, 'sub', 'b.txt'), 'b');
  await fsp.writeFile(path.join(dir, 'c.tmp'), 'c');
  await fsp.writeFile(path.join(dir, '.DS_Store'), 'd');

  const files = await scanLocal(dir, DEFAULT_EXCLUDES);
  assert.deepEqual([...files.keys()].sort(), ['a.txt', 'sub/b.txt']);
  const tree = await scanLocalTree(dir, DEFAULT_EXCLUDES);
  assert.deepEqual([...tree.dirs], ['sub']);

  assert.equal(isExcluded('.git/config', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('node_modules/x/y.js', DEFAULT_EXCLUDES), true);
  assert.equal(isExcluded('carpeta/normal.txt', DEFAULT_EXCLUDES), false);
  assert.match(
    conflictNameFor('docs/informe final.pdf', 'PC-PRUEBA', new Date(2026, 0, 2, 3, 4)),
    /^docs\/informe final \(conflicto PC-PRUEBA 2026-01-02 03-04\)\.pdf$/
  );
});

test('la sesión guardada contiene token pero nunca contraseña', async (t) => {
  const env = await setup(t);
  const session = loadSession(path.join(env.dataDir, 'sync', 'session.json'));
  assert.ok(session);
  assert.equal(session.user.username, 'ana');
  assert.ok(!('password' in session));
});

// ---------------------------------------------------------------------------
// Validación sintáctica de los scripts de PowerShell 5.1
// ---------------------------------------------------------------------------

function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: `${stderr}\n${err}` }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('los scripts .ps1 son válidos para el parser de PowerShell 5.1', async (t) => {
  const scriptsDir = path.join(REPO_ROOT, 'scripts');
  const files = fs.existsSync(scriptsDir)
    ? (await fsp.readdir(scriptsDir)).filter((file) => file.toLowerCase().endsWith('.ps1')).sort()
    : [];
  if (files.length === 0) {
    t.skip('todavía no hay scripts .ps1');
    return;
  }
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.existsSync(powershell)) {
    t.skip('PowerShell 5.1 no disponible en este equipo');
    return;
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'np-ps-'));
  t.after(async () => fsp.rm(tmpDir, { recursive: true, force: true }));
  const runner = path.join(tmpDir, 'validar.ps1');
  const list = files
    .map((file) => `'${path.join(scriptsDir, file).replace(/'/g, "''")}'`)
    .join(',\n');
  await fsp.writeFile(
    runner,
    [
      '$ErrorActionPreference = "Stop"',
      `$files = @(\n${list}\n)`,
      '$bad = 0',
      'foreach ($f in $files) {',
      '  $errs = $null',
      '  [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$errs)',
      '  if ($errs -and @($errs).Count -gt 0) {',
      '    $bad = 1',
      '    foreach ($e in $errs) {',
      '      Write-Output ("ERROR " + [System.IO.Path]::GetFileName($f) + " linea " + $e.Extent.StartLineNumber + ": " + $e.Message)',
      '    }',
      '  } else {',
      '    Write-Output ("OK " + [System.IO.Path]::GetFileName($f))',
      '  }',
      '}',
      'exit $bad',
      ''
    ].join('\r\n'),
    'utf8'
  );

  const result = await runProcess(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner],
    { cwd: REPO_ROOT }
  );
  assert.equal(result.code, 0, `el parser reportó errores:\n${result.stdout}\n${result.stderr}`);
  const okLines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('OK '));
  assert.equal(okLines.length, files.length, `no se validaron todos los scripts:\n${result.stdout}`);
});
