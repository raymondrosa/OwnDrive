// Router HTTP, seguridad de cabeceras, autenticacion, CSRF y servido de estaticos.
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, validateName, readJson, parseCookies, securityHeaders, safeEqual, mimeType, ipOf } from './util.js';
import { VERSION } from './config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '..', 'public');

const JSON_TYPE = /^application\/json\b/i;
const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

function route(method, pattern, handler, opts = {}) {
  return { method, pattern, segments: pattern.split('/').filter(Boolean), handler, ...opts };
}

function buildRoutes(s) {
  return [
    // Salud
    route('GET', '/api/health', async () => ({ json: { ok: true, version: VERSION, time: new Date().toISOString(), officePreview: typeof s.files.officeConverterAvailable === 'function' ? s.files.officeConverterAvailable() : false } }), { auth: false }),
    // Autenticacion
    route('POST', '/api/auth/login', s.auth.login, { auth: false }),
    route('POST', '/api/auth/register', s.auth.register, { auth: false }),
    route('POST', '/api/auth/token', s.auth.loginToken, { auth: false }),
    route('POST', '/api/auth/logout', s.auth.logout),
    route('GET', '/api/auth/me', s.auth.me),
    route('POST', '/api/auth/password', s.auth.changePassword),
    route('GET', '/api/auth/sessions', s.auth.listSessions),
    route('DELETE', '/api/auth/sessions/:id', s.auth.revokeSession),
    route('POST', '/api/auth/2fa/setup', s.auth.setup2fa),
    route('POST', '/api/auth/2fa/enable', s.auth.enable2fa),
    route('POST', '/api/auth/2fa/disable', s.auth.disable2fa),
    // Archivos
    route('GET', '/api/files', s.files.listFiles),
    route('POST', '/api/files/folders', s.files.createFolder),
    route('PATCH', '/api/files/folders/:id', s.files.updateFolder),
    route('DELETE', '/api/files/folders/:id', s.files.deleteFolder),
    route('POST', '/api/files/bulk-rename', s.files.bulkRename),
    route('POST', '/api/files/upload/init', s.files.initUpload),
    route('PUT', '/api/files/upload/:uploadId/chunks/:index', s.files.putChunk, { raw: true }),
    route('POST', '/api/files/upload/:uploadId/complete', s.files.completeUpload),
    route('DELETE', '/api/files/upload/:uploadId', s.files.cancelUpload),
    route('GET', '/api/files/:id', s.files.getFile),
    route('GET', '/api/files/:id/download', s.files.downloadFile),
    route('GET', '/api/files/:id/preview', s.files.previewFile),
    route('GET', '/api/files/:id/preview.pdf', s.files.previewOfficePdf),
    route('PATCH', '/api/files/:id', s.files.updateFile),
    route('DELETE', '/api/files/:id', s.files.deleteFile),
    route('GET', '/api/files/:id/versions', s.files.listVersions),
    route('POST', '/api/files/:id/versions/:version/restore', s.files.restoreVersion),
    route('GET', '/api/sync/changes', s.files.syncChanges),
    route('GET', '/api/search', s.files.searchFiles),
    route('GET', '/api/trash', s.files.listTrash),
    route('POST', '/api/trash/:kind/:id/restore', s.files.restoreTrash),
    route('DELETE', '/api/trash/:kind/:id', s.files.purgeTrash),
    route('POST', '/api/trash/empty', s.files.emptyTrash),
    // Compartidos
    route('POST', '/api/shares', s.shares.createShare),
    route('GET', '/api/shares', s.shares.listShares),
    route('DELETE', '/api/shares/:id', s.shares.revokeShare),
    // Publico (enlaces compartidos)
    route('GET', '/api/public/shares/:token', s.shares.publicInfo, { auth: false, csrf: false }),
    route('POST', '/api/public/shares/:token/unlock', s.shares.publicUnlock, { auth: false, csrf: false }),
    route('GET', '/api/public/shares/:token/download', s.shares.publicDownload, { auth: false, csrf: false }),
    // Administracion
    route('GET', '/api/admin/users', s.admin.listUsers),
    route('POST', '/api/admin/users', s.admin.createUser),
    route('PATCH', '/api/admin/users/:id', s.admin.updateUser),
    route('DELETE', '/api/admin/users/:id', s.admin.deleteUser),
    route('GET', '/api/admin/stats', s.admin.stats),
    route('GET', '/api/admin/audit', s.admin.listAudit),
    route('GET', '/api/admin/audit/verify', s.admin.verifyAudit)
  ];
}

function matchRoute(routes, method, segments) {
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.segments.length !== segments.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.segments.length; i++) {
      const expected = r.segments[i];
      if (expected.startsWith(':')) {
        try {
          params[expected.slice(1)] = decodeURIComponent(segments[i]);
        } catch {
          // Percent-encoding malformado: es una peticion invalida, no un error interno.
          throw new ApiError('BAD_REQUEST', 'URL invalida', 400);
        }
      } else if (expected !== segments[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const HTML_PAGES = {
  '/': 'index.html',
  '/login': 'login.html',
  '/compartido': 'share.html'
};

function serveStatic(res, pathname, method) {
  let rel;
  if (pathname === '/' || pathname === '/login' || pathname === '/compartido') {
    rel = HTML_PAGES[pathname];
  } else if (pathname.startsWith('/s/')) {
    rel = 'share.html';
  } else {
    rel = pathname.replace(/^\/+/, '');
  }
  if (!rel || rel.includes('\0')) return false;
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!isInside(PUBLIC_DIR, full) || !existsSync(full)) return false;
  let st;
  try {
    st = statSync(full);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  const ext = path.extname(full).toLowerCase();
  const type = mimeType(full);
  res.setHeader('Content-Type', type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', ext === '.html' ? 'no-store' : 'no-cache');
  if (ext === '.html') {
    res.setHeader('Content-Security-Policy', securityHeaders()['Content-Security-Policy']);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  if (ext === '.svg' || ext === '.png' || ext === '.ico') {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
  res.statusCode = 200;
  res.setHeader('Content-Length', String(st.size));
  if (method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(full);
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
  return true;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof ApiError) {
    const payload = { error: { code: err.code, message: err.message, ...(err.extra || {}) } };
    sendJson(res, err.status, payload);
    return;
  }
  sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Error interno del servidor' } });
}

// Los tokens de enlaces publicos son capacidades de acceso: no deben quedar en los logs.
function redactPath(pathname) {
  return String(pathname)
    .replace(/(\/api\/public\/shares\/)[^/]+/, '$1:token')
    .replace(/(\/s\/)[^/]+/, '$1:token');
}

async function pumpStream(res, status, headers, stream) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) res.setHeader(k, v);
  }
  let closed = false;
  res.on('close', () => {
    closed = true;
    if (typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!closed) {
      res.destroy();
    }
  });
  for await (const chunk of stream) {
    if (closed) break;
    if (!res.write(chunk)) {
      await new Promise((resolve) => res.once('drain', resolve));
    }
  }
  if (!closed) res.end();
}

export function createApp({ config, db, services, logger }) {
  const routes = buildRoutes(services);
  const log = logger.child ? logger.child('http') : logger;

  return async function handle(req, res) {
    const started = Date.now();
    const headers = securityHeaders();
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const method = (req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://placeholder.local');
    } catch {
      sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: 'URL invalida' } });
      return;
    }
    const rawPath = url.pathname;
    const pathname = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : '/';
    const segments = pathname.split('/').filter(Boolean);
    const ip = ipOf(req);

    // Estaticos (solo GET/HEAD y fuera de /api)
    if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
      if (serveStatic(res, pathname, method)) return;
    }

    let match;
    try {
      match = matchRoute(routes, method, segments);
    } catch (err) {
      sendError(res, err instanceof ApiError ? err : new ApiError('BAD_REQUEST', 'URL invalida', 400));
      return;
    }
    if (!match) {
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Recurso no encontrado' } });
      } else {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'No encontrado' } });
      }
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const ctx = {
      req,
      res,
      method,
      path: pathname,
      params: match.params,
      query: Object.fromEntries(url.searchParams.entries()),
      cookies,
      ip,
      config,
      db,
      services,
      log,
      user: null,
      session: null,
      body: {},
      started
    };

    try {
      const r = match.route;
      const needsAuth = r.auth !== false;
      if (needsAuth) {
        const auth = await services.auth.authenticate(ctx);
        if (!auth || !auth.user) {
          throw new ApiError('UNAUTHORIZED', 'Debe iniciar sesion', 401);
        }
        ctx.user = auth.user;
        ctx.session = auth.session;
      }

      // CSRF solo aplica a sesiones por cookie; los tokens Bearer (agente de sync) no lo necesitan
      // y no pueden ser forjados por un sitio externo, porque el navegador no envia Authorization.
      if (MUTATING.has(method) && r.csrf !== false && ctx.session && ctx.session.kind !== 'api') {
        const sent = req.headers['x-csrf-token'];
        if (!sent || !safeEqual(String(sent), String(ctx.session.csrf))) {
          throw new ApiError('FORBIDDEN', 'Token CSRF invalido o ausente', 403);
        }
      }

      if (!r.raw) {
        if (MUTATING.has(method) && JSON_TYPE.test(req.headers['content-type'] || '')) {
          ctx.body = await readJson(req, 1024 * 1024);
        }
      }

      const result = await r.handler(ctx);
      await sendResult(res, result, req);
      log.info('peticion', {
        method,
        path: redactPath(pathname),
        status: res.statusCode,
        ms: Date.now() - started,
        ip,
        user: ctx.user ? ctx.user.id : null
      });
    } catch (err) {
      if (err instanceof ApiError) {
        log.warn('peticion rechazada', { method, path: redactPath(pathname), code: err.code, status: err.status, ip, user: ctx.user ? ctx.user.id : null });
        sendError(res, err);
      } else {
        log.error('error interno', { method, path: redactPath(pathname), message: err.message, stack: err.stack, ip });
        sendError(res, new ApiError('INTERNAL', 'Error interno del servidor', 500));
      }
    }
  };
}

async function sendResult(res, result, req) {
  if (result === undefined || result === null) {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (result.noContent) {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (result.redirect) {
    res.statusCode = result.status || 302;
    res.setHeader('Location', result.redirect);
    res.end();
    return;
  }
  if (result.stream) {
    await pumpStream(res, result.status || 200, result.headers, result.stream);
    return;
  }
  if (result.text !== undefined) {
    res.statusCode = result.status || 200;
    res.setHeader('Content-Type', result.contentType || 'text/plain; charset=utf-8');
    res.end(String(result.text));
    return;
  }
  if (result.json !== undefined) {
    sendJson(res, result.status || 200, result.json, result.headers);
    return;
  }
  sendJson(res, 200, { ok: true });
}

export function publicDir() {
  return PUBLIC_DIR;
}
