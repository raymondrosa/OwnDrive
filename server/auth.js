// Identidad: autenticacion por cookie/Bearer, sesiones revocables, CSRF, bloqueo por
// intentos fallidos, 2FA TOTP con codigos de recuperacion y anti-replay.
import { randomBytes } from 'node:crypto';
import * as crypto from './crypto.js';
import { prepare } from './db.js';
import * as util from './util.js';
import * as audit from './audit.js';
import * as ratelimit from './ratelimit.js';

export const SESSION_COOKIE = 'np_session';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_IP_LIMIT = 20;
const LOGIN_USER_LIMIT = 10;
const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60 * 1000;
const LAST_SEEN_THROTTLE_MS = 60 * 1000;
const TOTP_AAD = 'np-totp-v1';
const RECOVERY_CODE_COUNT = 10;
// 32 simbolos sin caracteres ambiguos (sin I, O, 0, 1): 256 % 32 === 0, muestreo uniforme.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_USER_AGENT = 255;
const MAX_TARGET = 255;

function text(value, max = MAX_TARGET) {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function tlsSecure(ctx) {
  return !ctx || !ctx.config || !ctx.config.tls || ctx.config.tls.enabled !== false;
}

function clientIp(ctx) {
  const ip = ctx && ctx.ip ? String(ctx.ip) : 'desconocido';
  return ip.length > 64 ? ip.slice(0, 64) : ip;
}

function userAgentOf(ctx) {
  const ua = ctx && ctx.req && ctx.req.headers ? ctx.req.headers['user-agent'] : null;
  return ua ? text(ua, MAX_USER_AGENT) : null;
}

/** Usuario publico: nunca incluye hash de contrasena, secreto TOTP ni codigos. */
export function publicUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name === null || row.display_name === undefined ? null : row.display_name,
    email: row.email === null || row.email === undefined ? null : row.email,
    isAdmin: Number(row.is_admin) === 1,
    status: row.status,
    quotaBytes: Number(row.quota_bytes || 0),
    usedBytes: Number(row.used_bytes || 0),
    totpEnabled: Number(row.totp_enabled) === 1,
    createdAt: Number(row.created_at)
  };
}

function publicSession(row) {
  return {
    id: row.session_id,
    userId: Number(row.user_id),
    kind: row.session_kind,
    csrf: row.session_csrf,
    userAgent: row.user_agent === null || row.user_agent === undefined ? null : row.user_agent,
    ip: row.session_ip === null || row.session_ip === undefined ? null : row.session_ip,
    createdAt: Number(row.session_created_at),
    lastSeen: Number(row.last_seen),
    expiresAt: Number(row.expires_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at)
  };
}

function tokenFrom(ctx) {
  const cookieToken = ctx && ctx.cookies ? ctx.cookies[SESSION_COOKIE] : null;
  if (typeof cookieToken === 'string' && cookieToken) return cookieToken;
  const header = ctx && ctx.req && ctx.req.headers ? ctx.req.headers.authorization : null;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
    if (match) return match[1];
  }
  return null;
}

function userRowById(db, id) {
  return prepare(db, 'SELECT * FROM users WHERE id = ?').get(Number(id));
}

function sessionJoinById(db, sessionId) {
  return prepare(db, `
    SELECT s.id AS session_id, s.kind AS session_kind, s.csrf AS session_csrf, s.user_agent,
           s.ip AS session_ip, s.created_at AS session_created_at, s.last_seen, s.expires_at, s.revoked_at,
           u.id AS user_id, u.username, u.display_name, u.email, u.is_admin, u.status, u.quota_bytes,
           u.used_bytes, u.totp_enabled, u.created_at AS user_created_at
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ?
  `).get(sessionId);
}

/**
 * Resuelve la sesion de una peticion (cookie np_session o Bearer).
 * @returns {{user:object, session:object}|null}
 */
export async function authenticate(ctx) {
  const token = tokenFrom(ctx);
  if (!token || !ctx || !ctx.db) return null;
  const sessionId = crypto.sha256Hex(token);
  const row = sessionJoinById(ctx.db, sessionId);
  if (!row) return null;
  const now = Date.now();
  if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
  if (Number(row.expires_at) <= now) return null;
  if (row.status !== 'active') return null;
  // last_seen como maximo una vez por minuto para no escribir en cada peticion.
  if (now - Number(row.last_seen) >= LAST_SEEN_THROTTLE_MS) {
    prepare(ctx.db, 'UPDATE sessions SET last_seen = ? WHERE id = ?').run(now, sessionId);
    row.last_seen = now;
  }
  const session = publicSession(row);
  const user = publicUser({
    id: row.user_id,
    username: row.username,
    display_name: row.display_name,
    email: row.email,
    is_admin: row.is_admin,
    status: row.status,
    quota_bytes: row.quota_bytes,
    used_bytes: row.used_bytes,
    totp_enabled: row.totp_enabled,
    created_at: row.user_created_at
  });
  return { user, session };
}

function requireAuthenticated(ctx) {
  if (!ctx || !ctx.user || !ctx.session) {
    throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  }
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

// El nombre visible se muestra en la interfaz: se descartan caracteres de control.
function sanitizeDisplayName(raw) {
  const cleaned = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  if (cleaned.length > 100) throw new util.ApiError('BAD_REQUEST', 'El nombre visible es demasiado largo', 400);
  return cleaned;
}

let dummyHash = null;
function dummyPasswordCheck(password) {
  // Iguala el costo de scrypt entre usuario inexistente y contrasena incorrecta.
  if (!dummyHash) dummyHash = crypto.hashPassword('np-dummy-password-para-timing-0');
  crypto.verifyPassword(password, dummyHash);
}

function rateLimited(hitResult) {
  return new util.ApiError('RATE_LIMITED', 'Demasiados intentos. Intente de nuevo mas tarde.', 429, {
    retryAfterSec: hitResult.retryAfterSec
  });
}

function normalizeRecoveryCode(code) {
  return String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function parseRecoveryCodes(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => typeof item === 'string');
  } catch {
    return [];
  }
}

function generateRecoveryCodes() {
  const codes = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    const bytes = randomBytes(10);
    let chars = '';
    for (const byte of bytes) chars += RECOVERY_ALPHABET[byte & 31];
    // 10 caracteres utiles (contrato) agrupados 5-5 para leerlos con facilidad.
    codes.push(`${chars.slice(0, 5)}-${chars.slice(5, 10)}`);
  }
  return codes;
}

function resetLoginCounters(db, userId) {
  prepare(db, 'UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(Number(userId));
}

function recordLoginFailure(ctx, user, username, reason) {
  const db = ctx.db;
  const now = Date.now();
  if (!user) {
    audit.log(db, { username: username || null, ip: clientIp(ctx), action: 'login.fail', detail: { reason } });
    return 'unauthorized';
  }
  const failed = Number(user.failed_logins || 0) + 1;
  if (failed >= MAX_FAILED_LOGINS) {
    const lockedUntil = now + LOCK_MS;
    prepare(db, 'UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(lockedUntil, Number(user.id));
    audit.log(db, {
      userId: Number(user.id),
      username: user.username,
      ip: clientIp(ctx),
      action: 'login.locked',
      target: `user:${user.id}`,
      detail: { reason: 'max_failed_logins', failedLogins: failed, lockMs: LOCK_MS }
    });
    return 'locked';
  }
  prepare(db, 'UPDATE users SET failed_logins = ? WHERE id = ?').run(failed, Number(user.id));
  audit.log(db, {
    userId: Number(user.id),
    username: user.username,
    ip: clientIp(ctx),
    action: 'login.fail',
    target: `user:${user.id}`,
    detail: { reason, failedLogins: failed }
  });
  return 'unauthorized';
}

function verifySecondFactor(ctx, user, body) {
  const db = ctx.db;
  const code = bodyString(body, 'totpCode').trim();
  if (!code) return 'missing';
  const secret = user.totp_secret_enc ? crypto.decryptMeta(user.totp_secret_enc, TOTP_AAD) : null;
  const clean = code.replace(/\s+/g, '');
  if (secret && /^\d{6}$/.test(clean)) {
    const step = crypto.verifyTotp(secret, clean);
    if (step !== null) {
      const last = user.totp_last_step === null || user.totp_last_step === undefined ? null : Number(user.totp_last_step);
      if (last !== null && step <= last) {
        audit.log(db, {
          userId: Number(user.id),
          username: user.username,
          ip: clientIp(ctx),
          action: 'login.fail',
          target: `user:${user.id}`,
          detail: { reason: 'totp_replay' }
        });
        return 'invalid';
      }
      prepare(db, 'UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, Number(user.id));
      user.totp_last_step = step;
      return 'ok';
    }
  }
  // Codigo de recuperacion (se consume al usarse).
  const hashes = parseRecoveryCodes(user.recovery_codes);
  const index = hashes.indexOf(crypto.recoveryHash(code));
  if (index >= 0) {
    hashes.splice(index, 1);
    prepare(db, 'UPDATE users SET recovery_codes = ? WHERE id = ?').run(JSON.stringify(hashes), Number(user.id));
    user.recovery_codes = JSON.stringify(hashes);
    audit.log(db, {
      userId: Number(user.id),
      username: user.username,
      ip: clientIp(ctx),
      action: 'login.success',
      target: `user:${user.id}`,
      detail: { kind: 'recovery_code', remainingRecoveryCodes: hashes.length }
    });
    return 'ok';
  }
  audit.log(db, {
    userId: Number(user.id),
    username: user.username,
    ip: clientIp(ctx),
    action: 'login.fail',
    target: `user:${user.id}`,
    detail: { reason: 'totp_invalid' }
  });
  return 'invalid';
}

function createSession(ctx, user, kind) {
  const now = Date.now();
  const ttl = kind === 'api'
    ? Number(ctx.config.apiTokenTtlMs) || 0
    : Number(ctx.config.sessionTtlMs) || 0;
  const token = crypto.randomToken(32);
  const id = crypto.sha256Hex(token);
  const csrf = crypto.randomToken(24);
  const ip = clientIp(ctx);
  const userAgent = userAgentOf(ctx);
  const expiresAt = now + ttl;
  prepare(ctx.db, `
    INSERT INTO sessions (id, user_id, kind, csrf, user_agent, ip, created_at, last_seen, expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(id, Number(user.id), kind, csrf, userAgent, ip, now, now, expiresAt);
  return { token, csrf, expiresAt, kind, ip, userAgent, createdAt: now };
}

/**
 * Flujo comun de login/token. Devuelve {twoFactorRequired:true} si falta el codigo
 * 2FA, o la sesion creada.
 */
async function performLogin(ctx, kind) {
  if (!ctx || !ctx.db || !ctx.config) throw new util.ApiError('INTERNAL', 'Contexto incompleto', 500);
  const body = await readBody(ctx);
  // Acotar el usuario: evita claves de rate-limit y registros de auditoria gigantes.
  const username = bodyString(body, 'username').trim().toLowerCase().slice(0, 64);
  const password = bodyString(body, 'password');
  const ip = clientIp(ctx);

  // 1) Limites por IP y por usuario antes de tocar la base de datos.
  const ipHit = ratelimit.hit(`login:${ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  if (!ipHit.allowed) throw rateLimited(ipHit);
  const userHit = ratelimit.hit(`login:${ip}:${username}`, LOGIN_USER_LIMIT, LOGIN_WINDOW_MS);
  if (!userHit.allowed) throw rateLimited(userHit);

  // 2) Usuario (misma respuesta si no existe).
  const user = username ? prepare(ctx.db, 'SELECT * FROM users WHERE username = ?').get(username) : null;
  if (!user) {
    dummyPasswordCheck(password);
    audit.log(ctx.db, { username: username || null, ip, action: 'login.fail', detail: { reason: 'unknown_user' } });
    throw new util.ApiError('UNAUTHORIZED', 'Usuario o contrasena incorrectos', 401);
  }

  // 3) Bloqueo vigente.
  const now = Date.now();
  const lockedUntil = user.locked_until === null || user.locked_until === undefined ? 0 : Number(user.locked_until);
  if (lockedUntil > now) {
    audit.log(ctx.db, {
      userId: Number(user.id),
      username: user.username,
      ip,
      action: 'login.locked',
      target: `user:${user.id}`,
      detail: { reason: 'locked_out', retryAfterSec: Math.ceil((lockedUntil - now) / 1000) }
    });
    throw new util.ApiError('LOCKED', 'Cuenta bloqueada temporalmente por intentos fallidos', 423, {
      retryAfterSec: Math.ceil((lockedUntil - now) / 1000)
    });
  }

  // 4) Contrasena.
  if (!crypto.verifyPassword(password, user.pw_hash)) {
    const outcome = recordLoginFailure(ctx, user, username, 'bad_credentials');
    if (outcome === 'locked') {
      throw new util.ApiError('LOCKED', 'Cuenta bloqueada temporalmente por intentos fallidos', 423, {
        retryAfterSec: Math.ceil(LOCK_MS / 1000)
      });
    }
    throw new util.ApiError('UNAUTHORIZED', 'Usuario o contrasena incorrectos', 401);
  }

  // 5) Cuenta deshabilitada: misma respuesta que credenciales invalidas.
  if (user.status !== 'active') {
    audit.log(ctx.db, {
      userId: Number(user.id),
      username: user.username,
      ip,
      action: 'login.fail',
      target: `user:${user.id}`,
      detail: { reason: 'account_disabled' }
    });
    throw new util.ApiError('UNAUTHORIZED', 'Usuario o contrasena incorrectos', 401);
  }

  // 6) Segundo factor.
  if (Number(user.totp_enabled) === 1) {
    const outcome = verifySecondFactor(ctx, user, body);
    if (outcome === 'missing') return { twoFactorRequired: true };
    if (outcome !== 'ok') {
      throw new util.ApiError('UNAUTHORIZED', 'Codigo de verificacion 2FA invalido', 401);
    }
  }

  // 7) Exito: resetea contadores y crea la sesion.
  resetLoginCounters(ctx.db, user.id);
  ratelimit.reset(`login:${ip}:${username}`);
  const session = createSession(ctx, user, kind);
  const fresh = userRowById(ctx.db, user.id) || user;
  audit.log(ctx.db, {
    userId: Number(user.id),
    username: user.username,
    ip,
    action: 'login.success',
    target: `user:${user.id}`,
    detail: { kind }
  });
  return {
    twoFactorRequired: false,
    user: publicUser(fresh),
    session,
    token: session.token,
    csrf: session.csrf,
    expiresAt: session.expiresAt,
    kind
  };
}

function twoFactorRequiredResult() {
  return {
    json: { error: { code: '2FA_REQUIRED', message: 'Se requiere el codigo de verificacion 2FA' } },
    status: 401
  };
}

/** POST /api/auth/login -> {user, csrf} + cookie. */
export async function login(ctx) {
  const result = await performLogin(ctx, 'web');
  if (result.twoFactorRequired) return twoFactorRequiredResult();
  const ttlSec = Math.floor((Number(ctx.config.sessionTtlMs) || 0) / 1000);
  util.setCookie(ctx.res, SESSION_COOKIE, result.token, {
    httpOnly: true,
    secure: tlsSecure(ctx),
    sameSite: 'Strict',
    maxAge: ttlSec,
    path: '/'
  });
  return { json: { user: result.user, csrf: result.csrf }, status: 200 };
}

/** POST /api/auth/token -> {token, expiresAt, user} (Bearer, sin cookie). */
export async function loginToken(ctx) {
  const result = await performLogin(ctx, 'api');
  if (result.twoFactorRequired) return twoFactorRequiredResult();
  return { json: { token: result.token, expiresAt: result.expiresAt, user: result.user }, status: 200 };
}

/** POST /api/auth/logout -> 204 */
export async function logout(ctx) {
  requireAuthenticated(ctx);
  const now = Date.now();
  prepare(ctx.db, 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, ctx.session.id);
  audit.log(ctx.db, {
    userId: Number(ctx.user.id),
    username: ctx.user.username,
    ip: clientIp(ctx),
    action: 'logout',
    target: `session:${ctx.session.id}`
  });
  util.clearCookie(ctx.res, SESSION_COOKIE, { httpOnly: true, secure: tlsSecure(ctx), sameSite: 'Strict', path: '/' });
  return { noContent: true, status: 204 };
}

/** GET /api/auth/me -> {user, csrf} */
export async function me(ctx) {
  requireAuthenticated(ctx);
  return { json: { user: ctx.user, csrf: ctx.session.csrf }, status: 200 };
}

async function revokeOtherSessions(ctx) {
  prepare(ctx.db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL')
    .run(Date.now(), Number(ctx.user.id), ctx.session.id);
}

/** POST /api/auth/password -> 204 (revoca las demas sesiones). */
export async function changePassword(ctx) {
  requireAuthenticated(ctx);
  const body = await readBody(ctx);
  const currentPassword = bodyString(body, 'currentPassword');
  const newPassword = body.newPassword;
  const row = userRowById(ctx.db, ctx.user.id);
  if (!row) throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  if (!crypto.verifyPassword(currentPassword, row.pw_hash)) {
    audit.log(ctx.db, {
      userId: Number(row.id),
      username: row.username,
      ip: clientIp(ctx),
      action: 'password.change',
      target: `user:${row.id}`,
      detail: { ok: false, reason: 'bad_current_password' }
    });
    throw new util.ApiError('UNAUTHORIZED', 'La contrasena actual no es correcta', 401);
  }
  util.validatePassword(newPassword);
  const now = Date.now();
  prepare(ctx.db, 'UPDATE users SET pw_hash = ?, updated_at = ? WHERE id = ?')
    .run(crypto.hashPassword(newPassword), now, Number(row.id));
  await revokeOtherSessions(ctx);
  audit.log(ctx.db, {
    userId: Number(row.id),
    username: row.username,
    ip: clientIp(ctx),
    action: 'password.change',
    target: `user:${row.id}`,
    detail: { ok: true }
  });
  return { noContent: true, status: 204 };
}

/** GET /api/auth/sessions -> {sessions:[...]} */
export async function listSessions(ctx) {
  requireAuthenticated(ctx);
  const rows = prepare(ctx.db, `
    SELECT id AS session_id, user_id, kind AS session_kind, csrf AS session_csrf, user_agent,
           ip AS session_ip, created_at AS session_created_at, last_seen, expires_at, revoked_at
      FROM sessions
     WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC
  `).all(Number(ctx.user.id), Date.now());
  const currentId = ctx.session.id;
  const sessions = rows.map((row) => ({
    id: row.session_id,
    kind: row.session_kind,
    ip: row.session_ip === null || row.session_ip === undefined ? null : row.session_ip,
    userAgent: row.user_agent === null || row.user_agent === undefined ? null : row.user_agent,
    createdAt: Number(row.session_created_at),
    lastSeen: Number(row.last_seen),
    current: row.session_id === currentId
  }));
  return { json: { sessions }, status: 200 };
}

/** DELETE /api/auth/sessions/:id -> 204 (solo sesiones propias). */
export async function revokeSession(ctx) {
  requireAuthenticated(ctx);
  const id = ctx.params && ctx.params.id ? String(ctx.params.id) : '';
  if (!id) throw new util.ApiError('BAD_REQUEST', 'Falta el id de la sesion', 400);
  const result = prepare(ctx.db, 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(Date.now(), id, Number(ctx.user.id));
  if (!result || Number(result.changes) === 0) {
    throw new util.ApiError('NOT_FOUND', 'Sesion no encontrada', 404);
  }
  audit.log(ctx.db, {
    userId: Number(ctx.user.id),
    username: ctx.user.username,
    ip: clientIp(ctx),
    action: 'session.revoke',
    target: `session:${id}`
  });
  return { noContent: true, status: 204 };
}

/** POST /api/auth/2fa/setup -> {secret, otpauthUrl, recoveryCodes} */
export async function setup2fa(ctx) {
  requireAuthenticated(ctx);
  const body = await readBody(ctx);
  const row = userRowById(ctx.db, ctx.user.id);
  if (!row) throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  const alreadyEnabled = Number(row.totp_enabled) === 1;
  // Reconfigurar el 2FA con una sesion robada permitiria desactivarlo en silencio:
  // si ya esta activo, exigir la contrasena actual como re-autenticacion.
  if (alreadyEnabled) {
    const password = bodyString(body, 'password');
    if (!password || !crypto.verifyPassword(password, row.pw_hash)) {
      throw new util.ApiError('UNAUTHORIZED', 'Para reconfigurar el 2FA debe confirmar su contrasena', 401);
    }
  }
  const secret = crypto.generateTotpSecret();
  const codes = generateRecoveryCodes();
  const hashes = codes.map((code) => crypto.recoveryHash(code));
  prepare(ctx.db, 'UPDATE users SET totp_secret_enc = ?, totp_enabled = 0, totp_last_step = NULL, recovery_codes = ?, updated_at = ? WHERE id = ?')
    .run(crypto.encryptMeta(secret, TOTP_AAD), JSON.stringify(hashes), Date.now(), Number(row.id));
  audit.log(ctx.db, {
    userId: Number(row.id),
    username: row.username,
    ip: clientIp(ctx),
    action: '2fa.setup',
    target: `user:${row.id}`,
    detail: { replacedEnabled: alreadyEnabled }
  });
  // Los codigos en claro se devuelven una sola vez; en la base solo queda su HMAC.
  return {
    json: {
      secret,
      otpauthUrl: crypto.otpauthUrl(secret, row.username),
      recoveryCodes: codes
    },
    status: 200
  };
}

/** POST /api/auth/2fa/enable {code} -> 204 */
export async function enable2fa(ctx) {
  requireAuthenticated(ctx);
  const body = await readBody(ctx);
  const code = bodyString(body, 'code').trim();
  if (!code) throw new util.ApiError('BAD_REQUEST', 'Falta el codigo TOTP', 400);
  const row = userRowById(ctx.db, ctx.user.id);
  if (!row || !row.totp_secret_enc) {
    throw new util.ApiError('BAD_REQUEST', 'Primero debe iniciar la configuracion 2FA', 400);
  }
  const secret = crypto.decryptMeta(row.totp_secret_enc, TOTP_AAD);
  const step = crypto.verifyTotp(secret, code);
  if (step === null) throw new util.ApiError('UNAUTHORIZED', 'Codigo TOTP invalido', 401);
  prepare(ctx.db, 'UPDATE users SET totp_enabled = 1, totp_last_step = ?, updated_at = ? WHERE id = ?')
    .run(step, Date.now(), Number(row.id));
  audit.log(ctx.db, {
    userId: Number(row.id),
    username: row.username,
    ip: clientIp(ctx),
    action: '2fa.enable',
    target: `user:${row.id}`
  });
  return { noContent: true, status: 204 };
}

/** POST /api/auth/2fa/disable {password} -> 204 */
export async function disable2fa(ctx) {
  requireAuthenticated(ctx);
  const body = await readBody(ctx);
  const password = bodyString(body, 'password');
  const row = userRowById(ctx.db, ctx.user.id);
  if (!row) throw new util.ApiError('UNAUTHORIZED', 'Sesion requerida', 401);
  if (!crypto.verifyPassword(password, row.pw_hash)) {
    throw new util.ApiError('UNAUTHORIZED', 'Contrasena incorrecta', 401);
  }
  prepare(ctx.db, 'UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_last_step = NULL, recovery_codes = NULL, updated_at = ? WHERE id = ?')
    .run(Date.now(), Number(row.id));
  audit.log(ctx.db, {
    userId: Number(row.id),
    username: row.username,
    ip: clientIp(ctx),
    action: '2fa.disable',
    target: `user:${row.id}`
  });
  return { noContent: true, status: 204 };
}

/** POST /api/auth/register -> {user, csrf} 201 + cookie (solo si registrationEnabled). */
export async function register(ctx) {
  if (!ctx || !ctx.config || ctx.config.registrationEnabled !== true) {
    throw new util.ApiError('FORBIDDEN', 'El registro publico esta deshabilitado', 403);
  }
  const body = await readBody(ctx);
  const username = util.validateUsername(bodyString(body, 'username'));
  const password = util.validatePassword(body.password);
  const displayName = sanitizeDisplayName(bodyString(body, 'displayName'));
  const email = bodyString(body, 'email').trim().toLowerCase() || null;
  if (displayName && displayName.length > 100) throw new util.ApiError('BAD_REQUEST', 'El nombre visible es demasiado largo', 400);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new util.ApiError('BAD_REQUEST', 'Correo electronico invalido', 400);

  const now = Date.now();
  let quota = 0;
  try {
    const quotaRow = prepare(ctx.db, 'SELECT value FROM settings WHERE key = ?').get('default_quota_bytes');
    quota = Number(quotaRow ? quotaRow.value : 0) || 0;
  } catch {
    quota = Number(ctx.config.defaultQuotaBytes) || 0;
  }
  let inserted;
  try {
    inserted = prepare(ctx.db, `
      INSERT INTO users (username, display_name, email, pw_hash, is_admin, status, quota_bytes, used_bytes, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, 'active', ?, 0, ?, ?)
    `).run(username, displayName, email, crypto.hashPassword(password), quota, now, now);
  } catch (err) {
    if (/unique|constraint/i.test(String(err && err.message))) {
      throw new util.ApiError('CONFLICT', 'Ese nombre de usuario ya existe', 409);
    }
    throw err;
  }
  const user = userRowById(ctx.db, Number(inserted.lastInsertRowid));
  const session = createSession(ctx, user, 'web');
  util.setCookie(ctx.res, SESSION_COOKIE, session.token, {
    httpOnly: true,
    secure: tlsSecure(ctx),
    sameSite: 'Strict',
    maxAge: Math.floor((Number(ctx.config.sessionTtlMs) || 0) / 1000),
    path: '/'
  });
  audit.log(ctx.db, {
    userId: Number(user.id),
    username: user.username,
    ip: clientIp(ctx),
    action: 'register',
    target: `user:${user.id}`
  });
  return { json: { user: publicUser(user), csrf: session.csrf }, status: 201 };
}
