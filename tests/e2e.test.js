// Pruebas de integracion end-to-end contra el servidor real (HTTP, sin TLS) y la CLI.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const USERNAME = 'admin';
const PASSWORD = 'NubeSegura-2026!';
const MARKER = 'SECRETO-NUBE-PRIVADA-2026';

let dataDir;
let tmpRoot;
let child;
let base;
let cookie = '';
let csrf = '';

function cli(args, input) {
  return spawnSync(NODE, ['server/cli.js', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    timeout: 60_000
  });
}

function waitForServer(proc, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`El servidor no arranco en ${timeoutMs}ms.\nstdout:\n${out}\nstderr:\n${err}`)), timeoutMs);
    const onData = (chunk) => {
      out += chunk.toString();
      const m = /Servidor escuchando en (http:\/\/[^\s]+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        resolve(m[1]);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (chunk) => { err += chunk.toString(); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`El servidor termino con codigo ${code} antes de escuchar.\nstdout:\n${out}\nstderr:\n${err}`));
    });
  });
}

async function api(method, p, { body, headers = {}, sendCookie = true, sendCsrf = true, rawBody = null, rawType = null } = {}) {
  const h = { ...headers };
  let payload = body;
  if (rawBody !== null) {
    payload = rawBody;
    if (rawType) h['content-type'] = rawType;
  } else if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (sendCookie && cookie) h.cookie = cookie;
  if (sendCsrf && csrf && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) h['x-csrf-token'] = csrf;
  const res = await fetch(base + p, { method, headers: h, body: payload });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* respuesta no JSON */ }
  return { status: res.status, json, text, headers: res.headers, setCookies };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function storeCookies(res) {
  if (res.setCookies.length) cookie = res.setCookies.map((c) => c.split(';')[0]).join('; ');
}

// Sesion alternativa (para pruebas de aislamiento entre usuarios).
async function loginAs(username, password) {
  const res = await api('POST', '/api/auth/login', { body: { username, password }, sendCookie: false, sendCsrf: false });
  assert.equal(res.status, 200, `login de ${username}: ${res.text}`);
  return {
    cookie: res.setCookies.map((c) => c.split(';')[0]).join('; '),
    csrf: res.json.csrf,
    user: res.json.user
  };
}

async function apiAs(session, method, p, { body, rawBody = null, rawType = null } = {}) {
  const h = {};
  if (session.cookie) h.cookie = session.cookie;
  if (session.csrf) h['x-csrf-token'] = session.csrf;
  let payload = body;
  if (rawBody !== null) {
    payload = rawBody;
    if (rawType) h['content-type'] = rawType;
  } else if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + p, { method, headers: h, body: payload });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* no JSON */ }
  return { status: res.status, json, text, headers: res.headers, setCookies };
}

before(async () => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'np-e2e-'));
  dataDir = path.join(tmpRoot, 'datos');
  const init = cli(['init', '--data-dir', dataDir]);
  assert.equal(init.status, 0, `cli init fallo:\n${init.stdout}\n${init.stderr}`);
  const create = cli(['create-user', '--username', USERNAME, '--admin', '--data-dir', dataDir], `${PASSWORD}\n`);
  assert.equal(create.status, 0, `cli create-user fallo:\n${create.stdout}\n${create.stderr}`);

  child = spawn(NODE, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, NP_DATA_DIR: dataDir, NP_TLS: '0', NP_PORT: '0', NP_HOST: '127.0.0.1', NP_LOG_LEVEL: 'error' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  base = await waitForServer(child);
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

test('GET /api/health responde sin autenticacion', async () => {
  const r = await api('GET', '/api/health', { sendCookie: false, sendCsrf: false });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.match(r.json.version, /^\d+\.\d+\.\d+$/);
});

test('las cabeceras de seguridad se aplican a todas las respuestas', async () => {
  const r = await api('GET', '/api/health', { sendCookie: false, sendCsrf: false });
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});

test('sin sesion el API privado responde 401', async () => {
  const r = await api('GET', '/api/files', { sendCookie: false });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, 'UNAUTHORIZED');
});

test('credenciales incorrectas no inician sesion', async () => {
  const r = await api('POST', '/api/auth/login', { body: { username: USERNAME, password: 'incorrecta-12345' }, sendCookie: false, sendCsrf: false });
  assert.equal(r.status, 401);
});

test('login correcto devuelve cookie, CSRF y usuario administrador', async () => {
  const r = await api('POST', '/api/auth/login', { body: { username: USERNAME, password: PASSWORD }, sendCookie: false, sendCsrf: false });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.user.username, USERNAME);
  assert.equal(r.json.user.isAdmin, true);
  assert.equal(r.json.user.totpEnabled, false);
  assert.ok(r.json.csrf && r.json.csrf.length >= 20);
  assert.ok(r.setCookies.some((c) => c.startsWith('np_session=')), 'debe establecer np_session');
  assert.match(r.setCookies.join(';'), /HttpOnly/i);
  assert.match(r.setCookies.join(';'), /SameSite=Strict/i);
  storeCookies(r);
  csrf = r.json.csrf;
});

test('GET /api/auth/me confirma la sesion y el CSRF', async () => {
  const r = await api('GET', '/api/auth/me');
  assert.equal(r.status, 200);
  assert.equal(r.json.user.username, USERNAME);
  assert.equal(r.json.csrf, csrf);
});

test('las peticiones mutantes sin CSRF se rechazan', async () => {
  const r = await api('POST', '/api/files/folders', { body: { name: 'sin-csrf' }, sendCsrf: false });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'FORBIDDEN');
});

test('crear carpeta y listar la raiz', async () => {
  const created = await api('POST', '/api/files/folders', { body: { name: 'Documentos' } });
  assert.equal(created.status, 201, created.text);
  const folder = created.json.folder;
  assert.ok(folder.id > 0);
  assert.equal(folder.name, 'Documentos');

  const list = await api('GET', '/api/files');
  assert.equal(list.status, 200);
  assert.ok(list.json.items.some((i) => i.kind === 'folder' && i.id === folder.id));
  assert.ok(list.json.quota && list.json.quota.used >= 0);
});

test('flujo de subida por trozos y descarga identica', async () => {
  const content = Buffer.from(`${MARKER}\nlinea uno\nlinea dos\n`);
  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'hola.txt', size: content.length, mime: 'text/plain', sha256: sha256(content) }
  });
  assert.equal(init.status, 201, init.text);
  const { uploadId, chunkSize, totalChunks } = init.json;
  assert.equal(totalChunks, 1);
  assert.equal(chunkSize, 1024 * 1024);

  const chunk = await api('PUT', `/api/files/upload/${uploadId}/chunks/0`, {
    rawBody: content,
    rawType: 'application/octet-stream'
  });
  assert.equal(chunk.status, 200, chunk.text);

  const done = await api('POST', `/api/files/upload/${uploadId}/complete`, { body: {} });
  assert.equal(done.status, 201, done.text);
  assert.equal(done.json.file.name, 'hola.txt');
  assert.equal(done.json.file.size, content.length);
  assert.equal(done.json.file.version, 1);

  const download = await api('GET', `/api/files/${done.json.file.id}/download`);
  assert.equal(download.status, 200);
  assert.equal(download.text, content.toString('utf8'));
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.equal(download.headers.get('accept-ranges'), 'bytes');
  assert.equal(download.headers.get('cache-control'), 'no-store');

  // El blob en disco no debe contener el texto claro
  const blobsRoot = path.join(dataDir, 'blobs');
  const blobs = [];
  for (const shard of readdirSync(blobsRoot)) {
    const shardDir = path.join(blobsRoot, shard);
    for (const uid of readdirSync(shardDir)) {
      for (const f of readdirSync(path.join(shardDir, uid))) {
        blobs.push(readFileSync(path.join(shardDir, uid, f)));
      }
    }
  }
  assert.ok(blobs.length >= 1, 'debe existir al menos un blob cifrado');
  for (const blob of blobs) {
    assert.equal(blob.includes(Buffer.from(MARKER)), false, 'el contenido en disco debe estar cifrado');
  }
});

test('archivo vacio se sube y descarga correctamente', async () => {
  const empty = Buffer.alloc(0);
  const init = await api('POST', '/api/files/upload/init', { body: { name: 'vacio.txt', size: 0, sha256: sha256(empty) } });
  assert.equal(init.status, 201, init.text);
  await api('PUT', `/api/files/upload/${init.json.uploadId}/chunks/0`, { rawBody: empty, rawType: 'application/octet-stream' });
  const done = await api('POST', `/api/files/upload/${init.json.uploadId}/complete`, { body: {} });
  assert.equal(done.status, 201, done.text);
  const download = await api('GET', `/api/files/${done.json.file.id}/download`);
  assert.equal(download.status, 200);
  assert.equal(download.text, '');
});

test('subida de varios trozos con hash verificado y rango HTTP', async () => {
  const content = Buffer.alloc(1024 * 1024 + 300 * 1024);
  for (let i = 0; i < content.length; i++) content[i] = (i * 7 + 13) % 256;
  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'grande.bin', size: content.length, mime: 'application/octet-stream', sha256: sha256(content) }
  });
  assert.equal(init.status, 201, init.text);
  const { uploadId, totalChunks } = init.json;
  assert.equal(totalChunks, 2);
  const chunkSize = 1024 * 1024;
  for (let i = 0; i < totalChunks; i++) {
    const piece = content.subarray(i * chunkSize, Math.min(content.length, (i + 1) * chunkSize));
    const r = await api('PUT', `/api/files/upload/${uploadId}/chunks/${i}`, { rawBody: piece, rawType: 'application/octet-stream' });
    assert.equal(r.status, 200, r.text);
  }
  const done = await api('POST', `/api/files/upload/${uploadId}/complete`, { body: {} });
  assert.equal(done.status, 201, done.text);
  assert.equal(done.json.file.size, content.length);

  const full = await fetch(`${base}/api/files/${done.json.file.id}/download`, { headers: { cookie } });
  const fullBuf = Buffer.from(await full.arrayBuffer());
  assert.equal(fullBuf.length, content.length);
  assert.equal(sha256(fullBuf), sha256(content));

  const ranged = await fetch(`${base}/api/files/${done.json.file.id}/download`, { headers: { cookie, range: 'bytes=100-199' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 100-199/${content.length}`);
  const part = Buffer.from(await ranged.arrayBuffer());
  assert.deepEqual(part, content.subarray(100, 200));
});

test('el hash declarado incorrecto se rechaza', async () => {
  const content = Buffer.from('contenido real');
  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'hash-malo.txt', size: content.length, sha256: sha256(Buffer.from('otra cosa')) }
  });
  assert.equal(init.status, 201, init.text);
  await api('PUT', `/api/files/upload/${init.json.uploadId}/chunks/0`, { rawBody: content, rawType: 'application/octet-stream' });
  const done = await api('POST', `/api/files/upload/${init.json.uploadId}/complete`, { body: {} });
  assert.ok(done.status >= 400, `debe fallar, respondio ${done.status}`);
});

test('nombres peligrosos se rechazan', async () => {
  for (const name of ['../fuera.txt', 'sub/dir.txt', 'con\\barra.txt', '..']) {
    const r = await api('POST', '/api/files/folders', { body: { name } });
    assert.equal(r.status, 400, `nombre ${name} debio rechazarse (${r.status})`);
  }
});

test('nueva version, historial y restauracion', async () => {
  const list = await api('GET', '/api/files');
  const file = list.json.items.find((i) => i.kind === 'file' && i.name === 'hola.txt');
  assert.ok(file, 'debe existir hola.txt');
  const v1Content = Buffer.from(`${MARKER}\nlinea uno\nlinea dos\n`);
  const v2Content = Buffer.from('contenido version dos');

  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'hola.txt', size: v2Content.length, mime: 'text/plain', sha256: sha256(v2Content), fileId: file.id, baseVersion: 1 }
  });
  assert.equal(init.status, 201, init.text);
  await api('PUT', `/api/files/upload/${init.json.uploadId}/chunks/0`, { rawBody: v2Content, rawType: 'application/octet-stream' });
  const done = await api('POST', `/api/files/upload/${init.json.uploadId}/complete`, { body: {} });
  assert.equal(done.status, 201, done.text);
  assert.equal(done.json.file.version, 2);

  const versions = await api('GET', `/api/files/${file.id}/versions`);
  assert.equal(versions.status, 200);
  assert.ok(versions.json.versions.length >= 2);

  const restore = await api('POST', `/api/files/${file.id}/versions/1/restore`, { body: {} });
  assert.equal(restore.status, 200, restore.text);
  const download = await api('GET', `/api/files/${file.id}/download`);
  assert.equal(download.text, v1Content.toString('utf8'));
});

test('conflicto de version con baseVersion obsoleto', async () => {
  const list = await api('GET', '/api/files');
  const file = list.json.items.find((i) => i.kind === 'file' && i.name === 'hola.txt');
  const content = Buffer.from('otra version mas');
  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'hola.txt', size: content.length, sha256: sha256(content), fileId: file.id, baseVersion: 1 }
  });
  assert.equal(init.status, 409, init.text);
  assert.equal(init.json.error.code, 'CONFLICT');
  assert.ok(init.json.error.serverFile);
});

test('enlaces compartidos con contrasena, descarga y revocacion', async () => {
  const list = await api('GET', '/api/files');
  const file = list.json.items.find((i) => i.kind === 'file' && i.name === 'hola.txt');
  const created = await api('POST', '/api/shares', {
    body: { fileId: file.id, password: 'Compartida-2026!', expiresInHours: 24, maxDownloads: 3 }
  });
  assert.equal(created.status, 201, created.text);
  const { token, url } = created.json.share;
  assert.ok(token);
  assert.match(url, /\/s\//);

  const info = await api('GET', `/api/public/shares/${token}`, { sendCookie: false, sendCsrf: false });
  assert.equal(info.status, 200);
  assert.equal(info.json.requiresPassword, true);
  assert.equal(info.json.name, 'hola.txt');

  const denied = await api('GET', `/api/public/shares/${token}/download`, { sendCookie: false, sendCsrf: false });
  assert.equal(denied.status, 401);

  const badUnlock = await api('POST', `/api/public/shares/${token}/unlock`, { body: { password: 'mal' }, sendCookie: false, sendCsrf: false });
  assert.equal(badUnlock.status, 401);

  const unlock = await api('POST', `/api/public/shares/${token}/unlock`, { body: { password: 'Compartida-2026!' }, sendCookie: false, sendCsrf: false });
  assert.equal(unlock.status, 204, unlock.text);
  const shareCookie = unlock.setCookies.map((c) => c.split(';')[0]).join('; ');
  const dl = await fetch(`${base}/api/public/shares/${token}/download`, { headers: { cookie: shareCookie } });
  assert.equal(dl.status, 200);
  assert.match(await dl.text(), /SECRETO-NUBE-PRIVADA-2026/);

  const revoked = await api('DELETE', `/api/shares/${created.json.share.id}`);
  assert.equal(revoked.status, 204);
  const afterRevoke = await api('GET', `/api/public/shares/${token}`, { sendCookie: false, sendCsrf: false });
  assert.equal(afterRevoke.status, 404);
});

test('papelera: eliminar, listar, restaurar y purgar', async () => {
  const list = await api('GET', '/api/files');
  const file = list.json.items.find((i) => i.kind === 'file' && i.name === 'vacio.txt');
  assert.ok(file);
  const del = await api('DELETE', `/api/files/${file.id}`);
  assert.equal(del.status, 204);
  const trash = await api('GET', '/api/trash');
  assert.equal(trash.status, 200);
  assert.ok(trash.json.items.some((i) => i.id === file.id && i.kind === 'file'));

  const restore = await api('POST', `/api/trash/file/${file.id}/restore`, { body: {} });
  assert.equal([200, 204].includes(restore.status), true, restore.text);
  const again = await api('GET', '/api/files');
  assert.ok(again.json.items.some((i) => i.id === file.id));
});

test('feed de cambios para sincronizacion', async () => {
  const r = await api('GET', '/api/sync/changes?since=0&limit=500');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.changes));
  assert.ok(r.json.changes.length > 0);
  assert.ok(r.json.cursor > 0);
  const first = r.json.changes[0];
  assert.ok(['file', 'folder'].includes(first.kind));
  assert.ok(['upsert', 'delete'].includes(first.action));
  assert.ok(typeof first.name === 'string' && first.name.length > 0);
});

test('busqueda por nombre', async () => {
  const r = await api('GET', `/api/search?q=hola`);
  assert.equal(r.status, 200);
  assert.ok(r.json.items.some((i) => i.name === 'hola.txt'));
});

test('administracion: estadisticas, usuarios y auditoria verificable', async () => {
  const stats = await api('GET', '/api/admin/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.json.users >= 1);
  assert.ok(stats.json.files >= 1);

  const users = await api('GET', '/api/admin/users');
  assert.equal(users.status, 200);
  assert.ok(users.json.users.some((u) => u.username === USERNAME));

  const created = await api('POST', '/api/admin/users', {
    body: { username: 'familia', password: 'Familiar-2026!', displayName: 'Familia', quotaBytes: 1024 * 1024 * 1024 }
  });
  assert.equal(created.status, 201, created.text);

  const updated = await api('PATCH', `/api/admin/users/${created.json.user.id}`, { body: { status: 'disabled' } });
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.json.user.status, 'disabled');

  const audit = await api('GET', '/api/admin/audit?limit=50');
  assert.equal(audit.status, 200);
  assert.ok(audit.json.entries.length > 0);
  const verified = await api('GET', '/api/admin/audit/verify');
  assert.equal(verified.status, 200);
  assert.equal(verified.json.ok, true, JSON.stringify(verified.json));
  assert.ok(verified.json.checked > 0);
});

test('URL con percent-encoding invalido responde 400 y no deja la conexion colgada', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${base}/api/files/%`, { signal: controller.signal });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'BAD_REQUEST');
  } finally {
    clearTimeout(timer);
  }
});

test('preview de PDF permite iframe del mismo origen y HTML no se sirve inline', async () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  const initPdf = await api('POST', '/api/files/upload/init', {
    body: { name: 'documento.pdf', size: pdf.length, mime: 'application/pdf', sha256: sha256(pdf) }
  });
  assert.equal(initPdf.status, 201, initPdf.text);
  await api('PUT', `/api/files/upload/${initPdf.json.uploadId}/chunks/0`, { rawBody: pdf, rawType: 'application/octet-stream' });
  const pdfFile = await api('POST', `/api/files/upload/${initPdf.json.uploadId}/complete`, { body: {} });
  assert.equal(pdfFile.status, 201, pdfFile.text);

  const preview = await fetch(`${base}/api/files/${pdfFile.json.file.id}/preview`, { headers: { cookie } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(preview.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal(Buffer.from(await preview.arrayBuffer()).length, pdf.length);

  const html = Buffer.from('<!doctype html><script>alert(1)</script>');
  const initHtml = await api('POST', '/api/files/upload/init', {
    body: { name: 'malicioso.html', size: html.length, mime: 'text/html', sha256: sha256(html) }
  });
  assert.equal(initHtml.status, 201, initHtml.text);
  await api('PUT', `/api/files/upload/${initHtml.json.uploadId}/chunks/0`, { rawBody: html, rawType: 'application/octet-stream' });
  const htmlFile = await api('POST', `/api/files/upload/${initHtml.json.uploadId}/complete`, { body: {} });
  assert.equal(htmlFile.status, 201, htmlFile.text);
  const htmlPreview = await api('GET', `/api/files/${htmlFile.json.file.id}/preview`);
  assert.equal(htmlPreview.status, 415, 'HTML jamas se sirve inline');
  const htmlDownload = await api('GET', `/api/files/${htmlFile.json.file.id}/download`);
  assert.equal(htmlDownload.status, 200);
  assert.match(htmlDownload.headers.get('content-disposition'), /^attachment/);
  assert.equal(htmlDownload.headers.get('x-content-type-options'), 'nosniff');
});

test('preview.pdf de Office: exige sesion y rechaza tipos no soportados', async () => {
  const content = Buffer.from('hola mundo');
  const init = await api('POST', '/api/files/upload/init', {
    body: { name: 'nota.txt', size: content.length, mime: 'text/plain', sha256: sha256(content) }
  });
  assert.equal(init.status, 201, init.text);
  await api('PUT', `/api/files/upload/${init.json.uploadId}/chunks/0`, { rawBody: content, rawType: 'application/octet-stream' });
  const done = await api('POST', `/api/files/upload/${init.json.uploadId}/complete`, { body: {} });
  assert.equal(done.status, 201, done.text);
  const fileId = done.json.file.id;

  const anonymous = await fetch(`${base}/api/files/${fileId}/preview.pdf`);
  assert.equal(anonymous.status, 401, 'la vista previa de Office no es publica');

  const wrongType = await api('GET', `/api/files/${fileId}/preview.pdf`);
  assert.equal(wrongType.status, 415);
  assert.match(wrongType.text, /no tiene vista previa de Office/i);
});

test('aislamiento entre usuarios: un usuario no accede a archivos, carpetas ni admin de otro', async () => {
  const created = await api('POST', '/api/admin/users', {
    body: { username: 'otro', password: 'Otro-Usuario-2026!' }
  });
  assert.equal(created.status, 201, created.text);
  const otro = await loginAs('otro', 'Otro-Usuario-2026!');

  const adminList = await api('GET', '/api/files');
  const file = adminList.json.items.find((i) => i.kind === 'file');
  const folder = adminList.json.items.find((i) => i.kind === 'folder');
  assert.ok(file && folder);

  assert.equal((await apiAs(otro, 'GET', `/api/files/${file.id}`)).status, 404);
  assert.equal((await apiAs(otro, 'GET', `/api/files/${file.id}/download`)).status, 404);
  assert.equal((await apiAs(otro, 'GET', `/api/files/${file.id}/versions`)).status, 404);
  assert.equal((await apiAs(otro, 'PATCH', `/api/files/${file.id}`, { body: { name: 'robado.txt' } })).status, 404);
  assert.equal((await apiAs(otro, 'DELETE', `/api/files/${file.id}`)).status, 404);
  assert.equal((await apiAs(otro, 'GET', `/api/files?folderId=${folder.id}`)).status, 404);
  assert.equal((await apiAs(otro, 'DELETE', `/api/files/folders/${folder.id}`)).status, 404);
  assert.equal((await apiAs(otro, 'GET', '/api/admin/users')).status, 403);
  assert.equal((await apiAs(otro, 'GET', '/api/admin/stats')).status, 403);
  assert.equal((await apiAs(otro, 'GET', '/api/admin/audit')).status, 403);

  const own = await apiAs(otro, 'GET', '/api/files');
  assert.equal(own.status, 200);
  assert.equal(own.json.items.length, 0, 'el usuario nuevo no debe ver archivos ajenos');
});

test('la papelera no purga archivos activos ni sobrescribe datos vivos', async () => {
  const list = await api('GET', '/api/files');
  const active = list.json.items.find((i) => i.kind === 'file');
  assert.ok(active);
  const r = await api('DELETE', `/api/trash/file/${active.id}`);
  assert.equal(r.status, 400, 'purgar un archivo activo debe rechazarse');
  const still = await api('GET', `/api/files/${active.id}`);
  assert.equal(still.status, 200);
});

test('2FA: reconfigurar exige contrasena y los codigos de recuperacion son 10 de 10 caracteres', async () => {
  const setup = await api('POST', '/api/auth/2fa/setup', { body: {} });
  assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.json.recoveryCodes.length, 10);
  for (const code of setup.json.recoveryCodes) {
    assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/, `codigo con formato inesperado: ${code}`);
  }
  const { totpCode } = await import('../server/crypto.js');
  const enable = await api('POST', '/api/auth/2fa/enable', { body: { code: totpCode(setup.json.secret) } });
  assert.equal(enable.status, 204, enable.text);

  const withoutPassword = await api('POST', '/api/auth/2fa/setup', { body: {} });
  assert.equal(withoutPassword.status, 401, 'con 2FA activo, reconfigurar sin contrasena debe fallar');

  const withPassword = await api('POST', '/api/auth/2fa/setup', { body: { password: PASSWORD } });
  assert.equal(withPassword.status, 200, withPassword.text);
  const me = await api('GET', '/api/auth/me');
  assert.equal(me.json.user.totpEnabled, false);
});

test('la auditoria acota nombres de usuario enormes (sin DoS de disco)', async () => {
  const huge = 'x'.repeat(5000);
  const r = await api('POST', '/api/auth/login', {
    body: { username: huge, password: 'lo-que-sea-123456' },
    sendCookie: false,
    sendCsrf: false
  });
  assert.equal(r.status, 401);
  const audit = await api('GET', '/api/admin/audit?limit=20');
  assert.equal(audit.status, 200);
  for (const entry of audit.json.entries) {
    if (entry.username) assert.ok(entry.username.length <= 64, `username de auditoria sin acotar: ${entry.username.length}`);
    if (entry.detail) assert.ok(String(entry.detail).length <= 4096);
  }
});

test('enlaces: tras 10 intentos fallidos de contrasena responde 429 con retryAfterSec', async () => {
  const list = await api('GET', '/api/files');
  const file = list.json.items.find((i) => i.kind === 'file');
  const created = await api('POST', '/api/shares', {
    body: { fileId: file.id, password: 'Contrasena-Larga-2026' }
  });
  assert.equal(created.status, 201, created.text);
  const token = created.json.share.token;
  const short = await api('POST', '/api/shares', { body: { fileId: file.id, password: 'corta' } });
  assert.equal(short.status, 400, 'contrasena de enlace demasiado corta debe rechazarse');

  let last;
  for (let i = 0; i < 11; i++) {
    last = await api('POST', `/api/public/shares/${token}/unlock`, {
      body: { password: `mal-${i}` },
      sendCookie: false,
      sendCsrf: false
    });
  }
  assert.equal(last.status, 429, JSON.stringify(last.json));
  assert.ok(last.json.error.retryAfterSec >= 1, 'la respuesta 429 debe indicar retryAfterSec');
  const correct = await api('POST', `/api/public/shares/${token}/unlock`, {
    body: { password: 'Contrasena-Larga-2026' },
    sendCookie: false,
    sendCsrf: false
  });
  assert.equal(correct.status, 429, 'mientras dure el bloqueo tampoco debe aceptar la correcta');
});

test('logout revoca la sesion', async () => {
  const out = await api('POST', '/api/auth/logout', { body: {} });
  assert.equal(out.status, 204);
  const me = await api('GET', '/api/auth/me');
  assert.equal(me.status, 401);
});

test('bulk-rename renombra en lote, detecta conflictos y exige sesion', async () => {
  const adminSession = await loginAs(USERNAME, PASSWORD);
  cookie = adminSession.cookie;
  csrf = adminSession.csrf;
  const stamp = Date.now();
  const suffix = String(stamp);
  async function uploadNamed(name, text) {
    const content = Buffer.from(text);
    const init = await api('POST', '/api/files/upload/init', {
      body: { name, size: content.length, mime: 'text/plain', sha256: sha256(content) }
    });
    assert.equal(init.status, 201, init.text);
    await api('PUT', `/api/files/upload/${init.json.uploadId}/chunks/0`, {
      rawBody: content,
      rawType: 'application/octet-stream'
    });
    const done = await api('POST', `/api/files/upload/${init.json.uploadId}/complete`, { body: {} });
    assert.equal(done.status, 201, done.text);
    return done.json.file.id;
  }

  const idA = await uploadNamed(`lote-a-${suffix}.txt`, 'a');
  const idB = await uploadNamed(`lote-b-${suffix}.txt`, 'b');
  const targetA = `Evento A ${suffix}.txt`;
  const targetB = `Evento B ${suffix}.txt`;

  const renamed = await api('POST', '/api/files/bulk-rename', {
    body: { items: [{ id: idA, name: targetA }, { id: idB, name: targetB }] }
  });
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual(
    renamed.json.files.map((file) => file.name).sort(),
    [targetA, targetB].sort()
  );

  const idC = await uploadNamed(`lote-c-${suffix}.txt`, 'c');
  const conflict = await api('POST', '/api/files/bulk-rename', {
    body: { items: [{ id: idC, name: targetA }] }
  });
  assert.equal(conflict.status, 409);

  const invalid = await api('POST', '/api/files/bulk-rename', {
    body: { items: [{ id: idC, name: 'mal/nombre.txt' }] }
  });
  assert.equal(invalid.status, 400);

  const duplicateBatch = await api('POST', '/api/files/bulk-rename', {
    body: { items: [{ id: idC, name: `dup-${suffix}.txt` }, { id: idA, name: `dup-${suffix}.txt` }] }
  });
  assert.equal(duplicateBatch.status, 409);

  const anonymous = await fetch(`${base}/api/files/bulk-rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [] })
  });
  assert.equal(anonymous.status, 401);
});