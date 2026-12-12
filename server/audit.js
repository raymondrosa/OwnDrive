// Auditoria con cadena HMAC encadenada (contrato §3).
// Cada fila cubre a la anterior mediante prev_hmac; el genero usa 'GENESIS'.
import { hmacHex } from './crypto.js';
import { prepare } from './db.js';

const GENESIS = 'GENESIS';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

// JSON canonico: claves ordenadas en todos los niveles para que el detalle sea estable.
function canonicalJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item) ?? 'null').join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]) ?? 'null'}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

// Texto que entra en el HMAC: NULL y undefined se tratan como cadena vacia.
function text(value) {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

function hmacFor(row) {
  const payload = [
    text(row.prev_hmac),
    Number(row.id) || 0,
    Number(row.ts) || 0,
    row.user_id === null || row.user_id === undefined ? '' : Number(row.user_id),
    text(row.action),
    text(row.target),
    text(row.detail),
    text(row.ip)
  ].join('|');
  return hmacHex('np-audit-v1', payload);
}

function toEntry(row) {
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    userId: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
    username: row.username ?? null,
    ip: row.ip ?? null,
    action: row.action,
    target: row.target ?? null,
    detail: row.detail ?? null,
    prevHmac: row.prev_hmac ?? null,
    hmac: row.hmac
  };
}

function lastHmac(db) {
  const row = prepare(db, 'SELECT hmac FROM audit ORDER BY id DESC LIMIT 1').get();
  return row && typeof row.hmac === 'string' ? row.hmac : GENESIS;
}

/**
 * Agrega una entrada de auditoria y la encadena con la anterior.
 * Nunca se guardan contrasenas, tokens ni nombres de archivo.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{userId?:number|null, username?:string|null, ip?:string|null, action:string,
 *          target?:string|null, detail?:string|object|null}} entry
 * @returns {object} fila insertada (forma de la API: camelCase)
 */
export function log(db, entry = {}) {
  // Campos acotados: la auditoria no debe poder inflarse con entradas gigantes (DoS de disco).
  const action = text(entry.action).slice(0, 64);
  if (!action) throw new Error('audit.log requiere action');
  const ts = Date.now();
  const userId = entry.userId === null || entry.userId === undefined ? null : Number(entry.userId);
  const username = entry.username === null || entry.username === undefined ? null : String(entry.username).slice(0, 64);
  const ip = entry.ip === null || entry.ip === undefined ? null : String(entry.ip).slice(0, 64);
  const target = entry.target === null || entry.target === undefined ? null : String(entry.target).slice(0, 200);
  const rawDetail = canonicalJson(entry.detail === undefined ? null : entry.detail);
  const detail = rawDetail === null ? null : String(rawDetail).slice(0, 4096);

  const prevHmac = lastHmac(db);
  // El id (AUTOINCREMENT) forma parte del HMAC, por eso se calcula despues del INSERT.
  const inserted = prepare(db,
    'INSERT INTO audit (ts, user_id, username, ip, action, target, detail, prev_hmac, hmac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ts, userId, username, ip, action, target, detail, prevHmac, '');
  const id = Number(inserted.lastInsertRowid);
  const hmac = hmacFor({ id, ts, user_id: userId, action, target, detail, ip, prev_hmac: prevHmac });
  prepare(db, 'UPDATE audit SET hmac = ? WHERE id = ?').run(hmac, id);
  return toEntry({ id, ts, user_id: userId, username, ip, action, target, detail, prev_hmac: prevHmac, hmac });
}

/**
 * Lista entradas, mas recientes primero.
 * @returns {{entries:object[], total:number}}
 */
export function list(db, opts = {}) {
  let limit = Math.trunc(Number(opts.limit ?? DEFAULT_LIMIT));
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  limit = Math.min(MAX_LIMIT, limit);
  let offset = Math.trunc(Number(opts.offset ?? 0));
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  const rows = prepare(db,
    'SELECT id, ts, user_id, username, ip, action, target, detail, prev_hmac, hmac FROM audit ORDER BY id DESC LIMIT ? OFFSET ?'
  ).all(limit, offset);
  const totalRow = prepare(db, 'SELECT COUNT(*) AS total FROM audit').get();
  return { entries: rows.map(toEntry), total: Number(totalRow ? totalRow.total : 0) };
}

/**
 * Verifica la cadena completa. Recalcula cada HMAC con el prev_hmac real de la
 * fila anterior; cualquier alteracion, borrado o reordenamiento rompe la cadena.
 * @returns {{ok:boolean, checked:number, brokenAt:number|null}}
 */
export function verify(db) {
  const rows = prepare(db,
    'SELECT id, ts, user_id, username, ip, action, target, detail, prev_hmac, hmac FROM audit ORDER BY id ASC'
  ).all();
  let previous = GENESIS;
  let checked = 0;
  for (const row of rows) {
    checked += 1;
    const expectedPrev = previous;
    const expectedHmac = hmacFor({ ...row, prev_hmac: expectedPrev });
    if (text(row.prev_hmac) !== expectedPrev || text(row.hmac) !== expectedHmac) {
      return { ok: false, checked, brokenAt: Number(row.id) };
    }
    previous = row.hmac;
  }
  return { ok: true, checked, brokenAt: null };
}

export const GENESIS_HMAC = GENESIS;
