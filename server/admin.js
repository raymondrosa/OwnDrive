// Administracion: usuarios, cuotas, estado, estadisticas y auditoria.
// Todos los handlers exigen ctx.user.isAdmin.
import { statfsSync } from 'node:fs';
import * as crypto from './crypto.js';
import { prepare } from './db.js';
import * as util from './util.js';
import * as audit from './audit.js';
import { publicUser } from './auth.js';

const MAX_EMAIL = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireAdmin(ctx) {
  if (!ctx || !ctx.user || ctx.user.isAdmin !== true) {
    throw new util.ApiError('FORBIDDEN', 'Requiere permisos de administrador', 403);
  }
}

function clientIp(ctx) {
  const ip = ctx && ctx.ip ? String(ctx.ip) : null;
  return ip && ip.length <= 64 ? ip : null;
}

async function readBody(ctx) {
  if (ctx && ctx.body && typeof ctx.body === 'object' && !Buffer.isBuffer(ctx.body)) return ctx.body;
  if (ctx && ctx.req && typeof ctx.req.on === 'function') return util.readJson(ctx.req);
  return {};
}

function bodyString(body, key) {
  const value = body ? body[key] : undefined;
  return typeof value === 'string' ? value : '';
}

function parseUserId(ctx) {
  const raw = ctx && ctx.params ? ctx.params.id : undefined;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new util.ApiError('BAD_REQUEST', 'Id de usuario invalido', 400);
  }
  return id;
}

function userById(db, id) {
  return prepare(db, 'SELECT * FROM users WHERE id = ?').get(id);
}

function normalizeDisplayName(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new util.ApiError('BAD_REQUEST', 'Nombre visible invalido', 400);
  // El nombre se muestra en la interfaz: se descartan caracteres de control.
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed) return null;
  if (trimmed.length > 100) throw new util.ApiError('BAD_REQUEST', 'El nombre visible supera 100 caracteres', 400);
  return trimmed;
}

function normalizeEmail(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new util.ApiError('BAD_REQUEST', 'Correo electronico invalido', 400);
  const email = value.trim().toLowerCase();
  if (!email) return null;
  if (email.length > MAX_EMAIL || !EMAIL_RE.test(email)) {
    throw new util.ApiError('BAD_REQUEST', 'Correo electronico invalido', 400);
  }
  return email;
}

function normalizeQuota(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new util.ApiError('BAD_REQUEST', 'Cuota invalida: entero de bytes mayor o igual a 0', 400);
  }
  return n;
}

function revokeUserSessions(db, userId) {
  return prepare(db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(Date.now(), Number(userId));
}

// Revoca todas las sesiones del usuario salvo la sesion actual (cambio de contrasena propio).
function revokeUserSessionsExcept(db, userId, keepSessionId) {
  if (!keepSessionId) return revokeUserSessions(db, userId);
  return prepare(db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL')
    .run(Date.now(), Number(userId), String(keepSessionId));
}

function auditAdmin(ctx, action, targetId, detail) {
  audit.log(ctx.db, {
    userId: ctx.user.id,
    username: ctx.user.username,
    ip: clientIp(ctx),
    action,
    target: targetId === null || targetId === undefined ? null : `user:${targetId}`,
    detail: detail === undefined ? null : detail
  });
}

/** GET /api/admin/users -> {users:[...]} */
export async function listUsers(ctx) {
  requireAdmin(ctx);
  const rows = prepare(ctx.db, 'SELECT * FROM users ORDER BY id ASC').all();
  return { json: { users: rows.map(publicUser) }, status: 200 };
}

/** POST /api/admin/users -> 201 {user} */
export async function createUser(ctx) {
  requireAdmin(ctx);
  const body = await readBody(ctx);
  const username = util.validateUsername(bodyString(body, 'username'));
  const password = util.validatePassword(body.password);
  const displayName = normalizeDisplayName(body.displayName);
  const email = normalizeEmail(body.email);
  const isAdmin = body.isAdmin === true || body.isAdmin === 1 ? 1 : 0;
  const quotaBytes = body.quotaBytes === undefined || body.quotaBytes === null
    ? defaultQuotaFor(ctx)
    : normalizeQuota(body.quotaBytes);
  const now = Date.now();
  let inserted;
  try {
    inserted = prepare(ctx.db, `
      INSERT INTO users (username, display_name, email, pw_hash, is_admin, status, quota_bytes, used_bytes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?, ?)
    `).run(username, displayName, email, crypto.hashPassword(password), isAdmin, quotaBytes, now, now);
  } catch (err) {
    if (/unique|constraint/i.test(String(err && err.message))) {
      throw new util.ApiError('CONFLICT', 'Ese nombre de usuario ya existe', 409);
    }
    throw err;
  }
  const user = userById(ctx.db, Number(inserted.lastInsertRowid));
  auditAdmin(ctx, 'admin.user.create', user.id, { isAdmin: isAdmin === 1, quotaBytes });
  return { json: { user: publicUser(user) }, status: 201 };
}

function defaultQuotaFor(ctx) {
  try {
    const row = prepare(ctx.db, 'SELECT value FROM settings WHERE key = ?').get('default_quota_bytes');
    return Number(row ? row.value : 0) || 0;
  } catch {
    return Number(ctx.config && ctx.config.defaultQuotaBytes) || 0;
  }
}

/** PATCH /api/admin/users/:id -> {user} */
export async function updateUser(ctx) {
  requireAdmin(ctx);
  const id = parseUserId(ctx);
  const target = userById(ctx.db, id);
  if (!target) throw new util.ApiError('NOT_FOUND', 'Usuario no encontrado', 404);
  const body = await readBody(ctx);
  const self = Number(ctx.user.id) === id;
  const sets = [];
  const values = [];
  const changed = [];

  if (Object.prototype.hasOwnProperty.call(body, 'displayName')) {
    sets.push('display_name = ?');
    values.push(normalizeDisplayName(body.displayName));
    changed.push('displayName');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'email')) {
    sets.push('email = ?');
    values.push(normalizeEmail(body.email));
    changed.push('email');
  }
  if (body.quotaBytes !== undefined) {
    sets.push('quota_bytes = ?');
    values.push(normalizeQuota(body.quotaBytes));
    changed.push('quotaBytes');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'status')) {
    if (body.status !== 'active' && body.status !== 'disabled') {
      throw new util.ApiError('BAD_REQUEST', "Estado invalido: use 'active' o 'disabled'", 400);
    }
    if (self && body.status === 'disabled') {
      throw new util.ApiError('FORBIDDEN', 'Un administrador no puede deshabilitar su propia cuenta', 403);
    }
    sets.push('status = ?');
    values.push(body.status);
    changed.push('status');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'isAdmin')) {
    const isAdmin = body.isAdmin === true || body.isAdmin === 1;
    if (self && !isAdmin) {
      throw new util.ApiError('FORBIDDEN', 'Un administrador no puede quitarse sus propios permisos', 403);
    }
    sets.push('is_admin = ?');
    values.push(isAdmin ? 1 : 0);
    changed.push('isAdmin');
  }
  if (body.password !== undefined && body.password !== null && body.password !== '') {
    util.validatePassword(body.password);
    sets.push('pw_hash = ?');
    values.push(crypto.hashPassword(body.password));
    changed.push('password');
  }
  if (!sets.length) {
    return { json: { user: publicUser(target) }, status: 200 };
  }
  sets.push('updated_at = ?');
  values.push(Date.now());
  values.push(id);
  prepare(ctx.db, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values);

  const disabling = Object.prototype.hasOwnProperty.call(body, 'status') && body.status === 'disabled';
  const passwordChanged = changed.includes('password');
  if (disabling) {
    revokeUserSessions(ctx.db, id);
  } else if (passwordChanged) {
    // Una contrasena restablecida por un administrador debe invalidar las sesiones robadas.
    if (self) revokeUserSessionsExcept(ctx.db, id, ctx.session && ctx.session.id);
    else revokeUserSessions(ctx.db, id);
  }
  const updated = userById(ctx.db, id);
  auditAdmin(ctx, 'admin.user.update', id, {
    fields: changed,
    ...(disabling ? { sessionsRevoked: true } : {}),
    ...(passwordChanged && !disabling ? { sessionsRevoked: true } : {})
  });
  return { json: { user: publicUser(updated) }, status: 200 };
}

/** DELETE /api/admin/users/:id -> 204 (deshabilitar + revocar sesiones). */
export async function deleteUser(ctx) {
  requireAdmin(ctx);
  const id = parseUserId(ctx);
  const target = userById(ctx.db, id);
  if (!target) throw new util.ApiError('NOT_FOUND', 'Usuario no encontrado', 404);
  if (Number(ctx.user.id) === id) {
    throw new util.ApiError('FORBIDDEN', 'Un administrador no puede eliminar su propia cuenta', 403);
  }
  prepare(ctx.db, "UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ?").run(Date.now(), id);
  revokeUserSessions(ctx.db, id);
  auditAdmin(ctx, 'admin.user.delete', id, { mode: 'disable' });
  return { noContent: true, status: 204 };
}

/** GET /api/admin/stats -> {users, files, folders, bytesUsed, shares, diskFree, diskTotal, uptimeSec} */
export async function stats(ctx) {
  requireAdmin(ctx);
  const row = prepare(ctx.db, `
    SELECT
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM files WHERE state = 'active') AS files,
      (SELECT COUNT(*) FROM folders WHERE state = 'active') AS folders,
      (SELECT COALESCE(SUM(used_bytes), 0) FROM users) AS bytes_used,
      (SELECT COUNT(*) FROM shares WHERE revoked_at IS NULL) AS shares
  `).get();
  let diskFree = 0;
  let diskTotal = 0;
  try {
    const stat = statfsSync(ctx.config.paths.data);
    diskFree = Number(stat.bsize) * Number(stat.bavail);
    diskTotal = Number(stat.bsize) * Number(stat.blocks);
  } catch {
    diskFree = 0;
    diskTotal = 0;
  }
  return {
    json: {
      users: Number(row ? row.users : 0),
      files: Number(row ? row.files : 0),
      folders: Number(row ? row.folders : 0),
      bytesUsed: Number(row ? row.bytes_used : 0),
      shares: Number(row ? row.shares : 0),
      diskFree,
      diskTotal,
      uptimeSec: Math.floor(process.uptime())
    },
    status: 200
  };
}

/** GET /api/admin/audit?limit=200&offset=0 -> {entries:[...], total} */
export async function listAudit(ctx) {
  requireAdmin(ctx);
  const query = (ctx && ctx.query) || {};
  const limit = util.clampInt(query.limit, 1, 1000, 200);
  const offset = util.clampInt(query.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const result = audit.list(ctx.db, { limit, offset });
  return { json: { entries: result.entries, total: result.total }, status: 200 };
}

/** GET /api/admin/audit/verify -> {ok, checked, brokenAt} */
export async function verifyAudit(ctx) {
  requireAdmin(ctx);
  return { json: audit.verify(ctx.db), status: 200 };
}
