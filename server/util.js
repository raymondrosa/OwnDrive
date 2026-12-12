// Utilidades compartidas: errores, HTTP, validacion, logs.
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

export class ApiError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const BAD_NAME = /[\/\\:*?"<>|\u0000-\u001f\u007f]/;
const MAX_NAME = 255;

export function validateName(raw) {
  if (typeof raw !== 'string') throw new ApiError('BAD_REQUEST', 'El nombre debe ser texto');
  const name = raw.normalize('NFC').trim();
  if (!name) throw new ApiError('BAD_REQUEST', 'El nombre no puede estar vacio');
  if (name.length > MAX_NAME) throw new ApiError('BAD_REQUEST', 'El nombre supera 255 caracteres');
  if (name === '.' || name === '..') throw new ApiError('BAD_REQUEST', 'Nombre reservado');
  if (BAD_NAME.test(name)) throw new ApiError('BAD_REQUEST', 'El nombre contiene caracteres no permitidos');
  if (name.endsWith('.')) throw new ApiError('BAD_REQUEST', 'El nombre no puede terminar en punto');
  return name;
}

const COMMON_PASSWORDS = new Set([
  '123456789012', 'password1234', 'contrasena123', 'qwertyuiop12', 'administrador',
  '1234567890123', 'nube12345678', 'onedrive1234', 'passwordpassword'
]);

export function validatePassword(pw) {
  if (typeof pw !== 'string') throw new ApiError('BAD_REQUEST', 'La contrasena debe ser texto');
  if (pw.length < 12) throw new ApiError('BAD_REQUEST', 'La contrasena debe tener al menos 12 caracteres');
  if (pw.length > 1024) throw new ApiError('BAD_REQUEST', 'La contrasena es demasiado larga');
  const lower = pw.toLowerCase().replace(/\s+/g, '');
  if (COMMON_PASSWORDS.has(lower)) throw new ApiError('BAD_REQUEST', 'Esa contrasena es demasiado comun');
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 2) throw new ApiError('BAD_REQUEST', 'Combine mayusculas, minusculas, numeros o simbolos');
  return pw;
}

export function validateUsername(raw) {
  if (typeof raw !== 'string') throw new ApiError('BAD_REQUEST', 'Usuario invalido');
  const u = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(u)) {
    throw new ApiError('BAD_REQUEST', 'Usuario: 3-32 caracteres, minúsculas, números, punto, guion o guion bajo');
  }
  return u;
}

export function readJson(req, limit = 1024 * 1024) {
  return readRaw(req, limit).then((buf) => {
    if (!buf.length) return {};
    try {
      const value = JSON.parse(buf.toString('utf8'));
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ApiError('BAD_REQUEST', 'El cuerpo debe ser un objeto JSON');
      }
      return value;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError('BAD_REQUEST', 'JSON invalido');
    }
  });
}

export function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) {
      reject(new ApiError('PAYLOAD_TOO_LARGE', 'Cuerpo de solicitud demasiado grande', 413));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        reject(new ApiError('PAYLOAD_TOO_LARGE', 'Cuerpo de solicitud demasiado grande', 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      req.removeListener('data', onData);
      resolve(Buffer.concat(chunks, size));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', reject);
  });
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    let value = part.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function cookieString(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || '/'}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  if (opts.expires) parts.push(`Expires=${opts.expires.toUTCString()}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.secure !== false) parts.push('Secure');
  parts.push(`SameSite=${opts.sameSite || 'Strict'}`);
  return parts.join('; ');
}

export function setCookie(res, name, value, opts = {}) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev.slice() : [String(prev)]) : [];
  list.push(cookieString(name, value, opts));
  res.setHeader('Set-Cookie', list);
}

export function clearCookie(res, name, opts = {}) {
  setCookie(res, name, '', { ...opts, maxAge: 0, expires: new Date(0) });
}

export function securityHeaders() {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "style-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-XSS-Protection': '0'
  };
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s + '='.repeat((4 - (s.length % 4)) % 4), 'base64');
}

export function randomId(bytes = 16) {
  return randomBytes(bytes).toString('hex');
}

export function contentDisposition(filename, mode = 'attachment') {
  const fallback = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(String(filename)).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${mode}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function ipOf(req) {
  const raw = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
  return raw.replace(/^::ffff:/, '') || 'desconocido';
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.map': 'application/json'
};

export function mimeType(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

export function parseRange(header, size) {
  if (!header || typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) return null;
  if (end > size - 1) end = size - 1;
  return { start, end };
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function nowMs() {
  return Date.now();
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_MAX_BYTES = 5 * 1024 * 1024;

export function createLogger(config = {}) {
  const level = LEVELS[config.logLevel] || LEVELS.info;
  const file = config.paths && config.paths.logs ? path.join(config.paths.logs, 'app.log') : null;
  let writesSinceCheck = 0;
  // Rotacion sencilla: app.log -> app.log.1 cuando supera 5 MiB (una generacion).
  function rotateIfNeeded() {
    if (!file) return;
    writesSinceCheck += 1;
    if (writesSinceCheck % 200 !== 0) return;
    try {
      if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, file + '.1');
    } catch {
      /* el archivo aun no existe o no se puede rotar: seguir escribiendo */
    }
  }
  function write(lvl, name, msg, fields) {
    if (LEVELS[lvl] < level) return;
    const entry = { ts: new Date().toISOString(), level: lvl, msg: String(msg), ...fields };
    if (name) entry.mod = name;
    const line = JSON.stringify(entry);
    if (file) {
      try {
        appendFileSync(file, line + '\n', { encoding: 'utf8' });
        rotateIfNeeded();
      } catch {
        /* disco lleno o sin permisos: no romper la peticion */
      }
    }
    if (lvl === 'error' || lvl === 'warn') process.stderr.write(line + '\n');
    else if (config.logToConsole !== false) process.stdout.write(line + '\n');
  }
  const logger = {
    debug: (msg, fields) => write('debug', null, msg, fields),
    info: (msg, fields) => write('info', null, msg, fields),
    warn: (msg, fields) => write('warn', null, msg, fields),
    error: (msg, fields) => write('error', null, msg, fields),
    child(name) {
      const prefix = name;
      return {
        debug: (msg, fields) => write('debug', prefix, msg, fields),
        info: (msg, fields) => write('info', prefix, msg, fields),
        warn: (msg, fields) => write('warn', prefix, msg, fields),
        error: (msg, fields) => write('error', prefix, msg, fields),
        child: (n) => logger.child(`${prefix}/${n}`)
      };
    }
  };
  return logger;
}
