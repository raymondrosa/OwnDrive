// Enlaces publicos a archivos: creacion, listado, revocacion y acceso sin sesion.
import * as crypto from './crypto.js';
import * as util from './util.js';
import { buildFileStream } from './files.js';

const SHARE_COOKIE = 'np_share';
const SHARE_COOKIE_TTL = 3600;
const MIN_HOURS = 1;
const MAX_HOURS = 8760;
const MIN_DOWNLOADS = 1;
const MAX_DOWNLOADS = 100000;

function nowMs() {
  return Date.now();
}

function currentUser(ctx) {
  const id = ctx.user && ctx.user.id;
  if (!id) throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new util.ApiError('UNAUTHORIZED', 'Usuario no disponible', 401);
  return row;
}

function parsePositiveInt(raw, label, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new util.ApiError('BAD_REQUEST', `${label} debe ser un entero entre ${min} y ${max}`);
  }
  return n;
}

function shareUrl(config, token) {
  const base = String((config && config.publicBaseUrl) || '').replace(/\/+$/, '');
  return `${base}/s/${token}`;
}

function findShareByToken(ctx, token) {
  if (typeof token !== 'string' || !token) {
    throw new util.ApiError('NOT_FOUND', 'Enlace no disponible', 404);
  }
  const hash = crypto.sha256Hex(token);
  const share = ctx.db.prepare('SELECT * FROM shares WHERE token_hash = ?').get(hash);
  if (!share || share.revoked_at) throw new util.ApiError('NOT_FOUND', 'Enlace no disponible', 404);
  if (share.expires_at !== null && Number(share.expires_at) <= nowMs()) {
    throw new util.ApiError('NOT_FOUND', 'Enlace no disponible', 404);
  }
  return share;
}

function shareFile(ctx, share) {
  const file = ctx.db.prepare('SELECT * FROM files WHERE id = ?').get(share.file_id);
  if (!file || file.state !== 'active') {
    throw new util.ApiError('NOT_FOUND', 'Archivo no disponible', 404);
  }
  return file;
}

function hasDownloadsLeft(share) {
  if (share.max_downloads === null || share.max_downloads === undefined) return true;
  return Number(share.download_count) < Number(share.max_downloads);
}

function cookiesOf(ctx) {
  if (ctx.cookies && typeof ctx.cookies === 'object') return ctx.cookies;
  const header = ctx.req && ctx.req.headers ? ctx.req.headers.cookie : null;
  return util.parseCookies(header);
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

export async function createShare(ctx) {
  const { db } = ctx;
  const body = ctx.body || {};
  const user = currentUser(ctx);
  const fileId = Number(body.fileId);
  if (!Number.isInteger(fileId) || fileId <= 0) {
    throw new util.ApiError('BAD_REQUEST', 'fileId invalido');
  }
  const file = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ? AND state = ?')
    .get(fileId, user.id, 'active');
  if (!file) throw new util.ApiError('NOT_FOUND', 'Archivo no encontrado', 404);

  let passwordHash = null;
  if (body.password !== undefined && body.password !== null && body.password !== '') {
    if (typeof body.password !== 'string') throw new util.ApiError('BAD_REQUEST', 'Contrasena invalida');
    if (body.password.length > 1024) throw new util.ApiError('BAD_REQUEST', 'Contrasena demasiado larga');
    // Un enlace publico se puede probar online: exigir un minimo realista.
    if (body.password.length < 8) {
      throw new util.ApiError('BAD_REQUEST', 'La contrasena del enlace debe tener al menos 8 caracteres');
    }
    passwordHash = crypto.hashPassword(body.password);
  }

  let expiresAt = null;
  if (body.expiresInHours !== undefined && body.expiresInHours !== null && body.expiresInHours !== '') {
    const hours = parsePositiveInt(body.expiresInHours, 'expiresInHours', MIN_HOURS, MAX_HOURS);
    expiresAt = nowMs() + hours * 60 * 60 * 1000;
  }

  let maxDownloads = null;
  if (body.maxDownloads !== undefined && body.maxDownloads !== null && body.maxDownloads !== '') {
    maxDownloads = parsePositiveInt(body.maxDownloads, 'maxDownloads', MIN_DOWNLOADS, MAX_DOWNLOADS);
  }

  const token = crypto.randomToken(32);
  const tokenHash = crypto.sha256Hex(token);
  const info = db.prepare(
    `INSERT INTO shares (token_hash, user_id, file_id, folder_id, password_hash, expires_at, max_downloads,
       download_count, created_at)
     VALUES (?,?,?,NULL,?,?,?,0,?)`
  ).run(tokenHash, user.id, file.id, passwordHash, expiresAt, maxDownloads, nowMs());
  const shareId = Number(info.lastInsertRowid);
  await auditLog(ctx, { action: 'share.create', target: String(shareId) });
  return {
    json: {
      share: {
        id: shareId,
        url: shareUrl(ctx.config, token),
        token,
        expiresAt,
        maxDownloads
      }
    },
    status: 201
  };
}

export async function listShares(ctx) {
  const { db } = ctx;
  const user = currentUser(ctx);
  const rows = db.prepare(
    `SELECT s.*, f.name_enc AS file_name_enc, f.size AS file_size
       FROM shares s
       LEFT JOIN files f ON f.id = s.file_id
      WHERE s.user_id = ?
      ORDER BY s.id DESC`
  ).all(user.id);
  const shares = rows.map((row) => ({
    id: row.id,
    fileId: row.file_id,
    name: row.file_name_enc ? crypto.decryptMeta(row.file_name_enc) : null,
    size: row.file_size === null || row.file_size === undefined ? null : row.file_size,
    requiresPassword: Boolean(row.password_hash),
    expiresAt: row.expires_at,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
    createdAt: row.created_at,
    revokedAt: row.revoked_at
  }));
  return { json: { shares } };
}

export async function revokeShare(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const user = currentUser(ctx);
  const shareId = Number(params.id);
  if (!Number.isInteger(shareId) || shareId <= 0) {
    throw new util.ApiError('BAD_REQUEST', 'Identificador de enlace invalido');
  }
  const row = db.prepare('SELECT * FROM shares WHERE id = ? AND user_id = ?').get(shareId, user.id);
  if (!row) throw new util.ApiError('NOT_FOUND', 'Enlace no encontrado', 404);
  if (!row.revoked_at) {
    db.prepare('UPDATE shares SET revoked_at = ? WHERE id = ?').run(nowMs(), shareId);
    await auditLog(ctx, { action: 'share.revoke', target: String(shareId) });
  }
  return { noContent: true };
}

// ---------- acceso publico (sin sesion) ----------

export async function publicInfo(ctx) {
  const params = ctx.params || {};
  const share = findShareByToken(ctx, params.token);
  const file = shareFile(ctx, share);
  return {
    json: {
      name: crypto.decryptMeta(file.name_enc),
      size: file.size,
      mime: file.mime,
      kind: 'file',
      requiresPassword: Boolean(share.password_hash),
      expiresAt: share.expires_at,
      maxDownloads: share.max_downloads,
      allowDownload: hasDownloadsLeft(share)
    }
  };
}

export async function publicUnlock(ctx) {
  const params = ctx.params || {};
  const body = ctx.body || {};
  const share = findShareByToken(ctx, params.token);
  shareFile(ctx, share);
  if (share.password_hash) {
    // Fuerza bruta online: limite por enlace + IP (compartido con el resto de intentos).
    const limiter = ctx.services && ctx.services.ratelimit;
    const limiterKey = `share-unlock:${share.id}:${ctx.ip || 'desconocida'}`;
    if (limiter && typeof limiter.hit === 'function') {
      const limit = limiter.hit(limiterKey, 10, 15 * 60 * 1000);
      if (!limit.allowed) {
        throw new util.ApiError('RATE_LIMITED', 'Demasiados intentos. Espere unos minutos antes de reintentar.', 429, {
          retryAfterSec: Math.max(1, Math.ceil(limit.retryAfterSec || 60))
        });
      }
    }
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || !crypto.verifyPassword(password, share.password_hash)) {
      throw new util.ApiError('UNAUTHORIZED', 'Contrasena incorrecta', 401);
    }
    if (limiter && typeof limiter.reset === 'function') limiter.reset(limiterKey);
  }
  const token = crypto.signToken({ sid: share.id }, 'share-access', SHARE_COOKIE_TTL);
  const secure = !(ctx.config && ctx.config.tls && ctx.config.tls.enabled === false);
  util.setCookie(ctx.res, SHARE_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    maxAge: SHARE_COOKIE_TTL
  });
  return { noContent: true };
}

export async function publicDownload(ctx) {
  const { db } = ctx;
  const params = ctx.params || {};
  const share = findShareByToken(ctx, params.token);
  const file = shareFile(ctx, share);

  if (share.password_hash) {
    const cookies = cookiesOf(ctx);
    const payload = crypto.verifyToken(cookies[SHARE_COOKIE], 'share-access');
    if (!payload || Number(payload.sid) !== Number(share.id)) {
      throw new util.ApiError('UNAUTHORIZED', 'Este enlace requiere contrasena', 401);
    }
  }

  const current = db.prepare(
    `UPDATE shares SET download_count = download_count + 1
      WHERE id = ?
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND (max_downloads IS NULL OR download_count < max_downloads)`
  ).run(share.id, nowMs());
  if (Number(current.changes) !== 1) {
    const fresh = db.prepare('SELECT * FROM shares WHERE id = ?').get(share.id);
    if (!fresh || fresh.revoked_at || (fresh.expires_at !== null && Number(fresh.expires_at) <= nowMs())) {
      throw new util.ApiError('NOT_FOUND', 'Enlace no disponible', 404);
    }
    throw new util.ApiError('FORBIDDEN', 'Este enlace ya no tiene descargas disponibles', 403);
  }

  return buildFileStream(ctx, { file, versionRow: null, inline: false });
}
