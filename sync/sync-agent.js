#!/usr/bin/env node
// =============================================================================
// sync/sync-agent.js — Agente de sincronización de Nube Privada.
//
// Node 24 puro, CERO dependencias npm. Mantiene una carpeta local sincronizada
// con el servidor de Nube Privada mediante la API HTTP descrita en
// docs/CONTRATO.md.
//
// Uso:
//   node sync/sync-agent.js login     guarda un token Bearer de larga vida
//   node sync/sync-agent.js sync      una pasada de sincronización
//   node sync/sync-agent.js watch     vigilancia continua (fs.watch + escaneo)
//   node sync/sync-agent.js status    estado local (sin red)
//   node sync/sync-agent.js logout    revoca el token y borra la sesión local
//   node sync/sync-agent.js help
//
// Flags:
//   --config <ruta>   configuración alternativa (por defecto <dataDir>/sync/config.json)
//   --data-dir <dir>  dataDir alternativo (por defecto %LOCALAPPDATA%\NubePrivada)
//   --once            alias de "sync" (una sola pasada)
//   --verbose         registro detallado (sin secretos)
//   --dry-run         simula la pasada: no escribe, no sube, no descarga
//   --insecure        SOLO pruebas: no valida el certificado TLS del servidor
//
// El motor se exporta para poder probarlo sin CLI:
//   scanLocal, scanLocalTree, syncOnce, watchLoop, normalizeConfig, ...
// =============================================================================

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { Readable, pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { defaultDataDir as defaultDataDirFromServer } from '../server/config.js';

const pipelineAsync = promisify(pipeline);

export const AGENT_VERSION = '1.0.0';

/** Códigos de salida documentados del CLI. */
export const EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  CONFIG: 2,
  AUTH: 3,
  PARTIAL: 4,
  USAGE: 5
});

const CHUNK_SIZE = 1024 * 1024;
const MAX_ERRORS = 20;
const RETRY_DELAYS = [250, 1000, 4000];
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_JSON_RESPONSE = 16 * 1024 * 1024;

/** Exclusiones por defecto (nombres o patrones glob por segmento de ruta). */
export const DEFAULT_EXCLUDES = Object.freeze([
  '.np-tmp',
  '*.np-tmp',
  '~$*',
  '*.tmp',
  '*.part',
  'desktop.ini',
  '.DS_Store',
  'thumbs.db',
  '.git',
  'node_modules',
  '$RECYCLE.BIN',
  'System Volume Information'
]);

// ---------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------

/** Error de configuración / uso del agente. `exitCode` lo usa el CLI. */
export class SyncError extends Error {
  constructor(code, message, exitCode = EXIT.ERROR) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** Respuesta HTTP no exitosa (conserva el JSON de error del servidor). */
export class HttpError extends Error {
  constructor(method, requestPath, status, json, text) {
    const apiError = json && json.error ? json.error : {};
    const code = apiError.code || `HTTP_${status}`;
    const message = apiError.message || (text && text.slice(0, 300)) || `HTTP ${status}`;
    super(`${method} ${requestPath} -> ${status} ${code}: ${message}`);
    this.name = 'HttpError';
    this.method = method;
    this.requestPath = requestPath;
    this.status = status;
    this.code = code;
    this.json = json || null;
    this.exitCode = EXIT.ERROR;
  }
}

// ---------------------------------------------------------------------------
// Utilidades básicas
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** sha256 en hex de un archivo, leído por streaming. */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function statOrNull(file) {
  try {
    return await fsp.stat(file);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

async function exists(file) {
  return Boolean(await statOrNull(file));
}

function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

/** Resuelve el dataDir igual que server/config.js (LOCALAPPDATA\NubePrivada). */
export function defaultDataDir() {
  try {
    const dir = defaultDataDirFromServer();
    if (dir) return path.resolve(dir);
  } catch {
    /* Si el módulo del servidor no está disponible, se replica la regla. */
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'NubePrivada');
}

/** Convierte un camino relativo de Windows a la forma canónica con '/'. */
export function toPosixRel(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/').replace(/^\/+/, '');
}

/** Rechaza rutas relativas con '..', componentes vacíos o absolutas. */
export function assertSafeRel(relPath) {
  const norm = toPosixRel(relPath);
  if (!norm) throw new SyncError('RUTA_INVALIDA', 'Ruta vacía', EXIT.ERROR);
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw new SyncError('RUTA_INVALIDA', `Ruta absoluta no permitida: ${relPath}`, EXIT.ERROR);
  }
  const parts = norm.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new SyncError('RUTA_INVALIDA', `Ruta no segura: ${relPath}`, EXIT.ERROR);
    }
  }
  return norm;
}

/** Ruta absoluta segura dentro de localDir a partir de una relativa con '/'. */
export function absFromRel(localDir, relPath) {
  const rel = assertSafeRel(relPath);
  const root = path.resolve(localDir);
  const abs = path.resolve(root, ...rel.split('/'));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new SyncError('RUTA_INVALIDA', `La ruta sale de la carpeta local: ${relPath}`, EXIT.ERROR);
  }
  return abs;
}

function parentOf(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx < 0 ? '' : relPath.slice(0, idx);
}

function depthOf(relPath) {
  return relPath.split('/').length;
}

/** Nombre de archivo seguro recibido del servidor (sin separadores ni '..'). */
function safeRemoteName(rawName) {
  if (typeof rawName !== 'string') return null;
  const name = rawName.normalize('NFC');
  if (!name || name === '.' || name === '..') return null;
  if (/[/\\\u0000-\u001f\u007f]/.test(name)) return null;
  if (name.endsWith(' ')) return null;
  return name;
}

function sanitizeDevice(deviceName) {
  const clean = String(deviceName || 'equipo')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return clean || 'equipo';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function stampFor(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}-${pad2(date.getMinutes())}`;
}

/**
 * Nombre de copia de conflicto:
 *   "nombre (conflicto <equipo> YYYY-MM-DD HH-mm).ext"
 * `attempt` > 0 añade un contador para evitar colisiones.
 */
export function conflictNameFor(relPath, deviceName, date = new Date(), attempt = 0) {
  const norm = toPosixRel(relPath);
  const idx = norm.lastIndexOf('/');
  const dir = idx >= 0 ? norm.slice(0, idx + 1) : '';
  const base = idx >= 0 ? norm.slice(idx + 1) : norm;
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  const counter = attempt > 0 ? ` ${attempt + 1}` : '';
  return `${dir}${stem} (conflicto ${sanitizeDevice(deviceName)} ${stampFor(date)}${counter})${ext}`;
}

async function nextConflictRel(ctx, relPath) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = conflictNameFor(relPath, ctx.config.deviceName, new Date(), attempt);
    if (!(await exists(absFromRel(ctx.config.localDir, candidate)))) return candidate;
  }
  throw new SyncError('CONFLICTO_NOMBRE', `No se pudo generar un nombre libre para ${relPath}`, EXIT.ERROR);
}

/** MIME aproximado por extensión (init acepta `mime` opcional). */
function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  const map = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
    '.mp4': 'video/mp4',
    '.mp3': 'audio/mpeg'
  };
  return map[ext] || null;
}

/** Escribe JSON de forma atómica (tmp + rename) con permisos restrictivos. */
function writeFileAtomicSync(file, contents, mode = 0o600) {
  ensureDirSync(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, contents, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* Windows ignora los modos POSIX */
  }
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Exclusiones y exploración del árbol local
// ---------------------------------------------------------------------------

function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/** Compila la lista de exclusiones a expresiones regulares (una vez por pasada). */
export function compileExcludes(patterns = DEFAULT_EXCLUDES) {
  return (Array.isArray(patterns) ? patterns : []).map(globToRegExp);
}

/**
 * ¿Está excluida una ruta relativa? Se compara cada segmento de la ruta.
 * Acepta patrones en texto (se compilan) o expresiones ya compiladas.
 */
export function isExcluded(relPath, patterns = DEFAULT_EXCLUDES) {
  const matchers = patterns.length && patterns[0] instanceof RegExp ? patterns : compileExcludes(patterns);
  const segments = toPosixRel(relPath).split('/');
  for (const segment of segments) {
    if (!segment) continue;
    for (const matcher of matchers) {
      if (matcher.test(segment)) return true;
    }
  }
  return false;
}

/**
 * Recorre el árbol local devolviendo archivos y carpetas.
 * Devuelve `{files: Map<rel,{size,mtimeMs}>, dirs: Set<rel>}`.
 * No sigue enlaces simbólicos y respeta las exclusiones.
 */
export async function scanLocalTree(dir, excludes = DEFAULT_EXCLUDES) {
  const root = path.resolve(dir);
  const matchers = excludes.length && excludes[0] instanceof RegExp ? excludes : compileExcludes(excludes);
  const files = new Map();
  const dirs = new Set();

  async function walk(rel) {
    const abs = rel ? path.join(root, ...rel.split('/')) : root;
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) return;
      throw err;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (isExcluded(childRel, matchers)) continue;
      if (entry.isDirectory()) {
        dirs.add(childRel);
        await walk(childRel);
      } else if (entry.isFile()) {
        try {
          const st = await fsp.stat(path.join(root, ...childRel.split('/')));
          files.set(childRel, { size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
      }
    }
  }

  await walk('');
  return { files, dirs };
}

/**
 * `scanLocal(dir, excludes)` → `Map<rutaRelativaCon'/', {size, mtimeMs}>`.
 * Es la función pública mínima del motor (los directorios se obtienen con
 * `scanLocalTree`).
 */
export async function scanLocal(dir, excludes = DEFAULT_EXCLUDES) {
  const tree = await scanLocalTree(dir, excludes);
  return tree.files;
}

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

/** Rutas persistentes del agente (todas bajo <dataDir>\sync). */
export function resolveSyncPaths(config = {}) {
  const dataDir = path.resolve(config.dataDir || process.env.NP_DATA_DIR || defaultDataDir());
  const syncDir = path.join(dataDir, 'sync');
  return {
    dataDir,
    syncDir,
    configFile: config.configPath || path.join(syncDir, 'config.json'),
    sessionFile: path.join(syncDir, 'session.json'),
    stateFile: path.join(syncDir, 'state.json'),
    lockFile: path.join(syncDir, 'agent.lock'),
    logFile: path.join(syncDir, 'sync.log')
  };
}

/** Configuración por defecto (nunca contiene secretos). */
export function defaultSyncConfig() {
  const dataDir = defaultDataDir();
  return {
    serverUrl: 'https://localhost:8443',
    localDir: path.join(os.homedir(), 'NubePrivada'),
    deviceName: os.hostname() || 'equipo',
    excludes: DEFAULT_EXCLUDES.slice(),
    caFile: path.join(dataDir, 'certs', 'server.crt'),
    intervalSec: 60
  };
}

/**
 * Normaliza y valida la configuración del agente.
 * `https:` usa por defecto `<dataDir>/certs/server.crt` si existe; `http:` se
 * acepta para pruebas locales (documentado en sync/README.md).
 */
export function normalizeConfig(raw = {}) {
  const dataDir = path.resolve(raw.dataDir || process.env.NP_DATA_DIR || defaultDataDir());
  const serverUrl = String(raw.serverUrl || process.env.NP_SERVER_URL || defaultSyncConfig().serverUrl)
    .trim()
    .replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new SyncError('URL_INVALIDA', `serverUrl inválida: ${serverUrl}`, EXIT.CONFIG);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SyncError('URL_INVALIDA', `serverUrl debe ser http o https: ${serverUrl}`, EXIT.CONFIG);
  }

  const localDir = path.resolve(raw.localDir || path.join(os.homedir(), 'NubePrivada'));

  let caFile = null;
  if (typeof raw.caFile === 'string' && raw.caFile.trim()) caFile = path.resolve(raw.caFile.trim());
  else if (raw.caFile === undefined && parsed.protocol === 'https:') {
    const auto = path.join(dataDir, 'certs', 'server.crt');
    if (fs.existsSync(auto)) caFile = auto;
  }

  const extraExcludes = Array.isArray(raw.excludes) ? raw.excludes.map(String) : [];
  const excludes = [...new Set([...DEFAULT_EXCLUDES, ...extraExcludes])];

  const interval = Number(raw.intervalSec);
  return {
    serverUrl,
    localDir,
    dataDir,
    deviceName: String(raw.deviceName || os.hostname() || 'equipo').slice(0, 64),
    excludes,
    caFile,
    intervalSec: Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : 60,
    insecure: Boolean(raw.insecure),
    dryRun: Boolean(raw.dryRun),
    verbose: Boolean(raw.verbose),
    token: raw.token ? String(raw.token) : null,
    configPath: raw.configPath ? path.resolve(raw.configPath) : null
  };
}

/**
 * Carga `<dataDir>\sync\config.json` (o `NP_SYNC_CONFIG` / `configPath`).
 * Si el archivo no existe devuelve la configuración por defecto.
 */
export function loadSyncConfig(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.NP_DATA_DIR || defaultDataDir());
  const configPath = path.resolve(
    options.configPath || process.env.NP_SYNC_CONFIG || path.join(dataDir, 'sync', 'config.json')
  );
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
    } catch (err) {
      throw new SyncError('CONFIG_INVALIDA', `No se pudo leer ${configPath}: ${err.message}`, EXIT.CONFIG);
    }
  }
  const merged = { ...fileConfig, ...(options.overrides || {}) };
  if (!merged.dataDir) merged.dataDir = dataDir;
  const config = normalizeConfig(merged);
  config.configPath = configPath;
  return config;
}

/** Guarda la configuración sin secretos (nunca guarda el token). */
export function saveSyncConfig(config, configPath = config.configPath) {
  if (!configPath) throw new SyncError('CONFIG_INVALIDA', 'Falta la ruta de configuración', EXIT.CONFIG);
  const out = {
    serverUrl: config.serverUrl,
    localDir: config.localDir,
    deviceName: config.deviceName,
    excludes: config.excludes,
    caFile: config.caFile,
    intervalSec: config.intervalSec
  };
  writeFileAtomicSync(configPath, JSON.stringify(out, null, 2) + '\n', 0o600);
  return out;
}

// ---------------------------------------------------------------------------
// Sesión, estado y bloqueo de instancia
// ---------------------------------------------------------------------------

/** Sesión persistida: `{token, expiresAt, user}`. NUNCA la contraseña. */
export function saveSession(sessionFile, session) {
  writeFileAtomicSync(sessionFile, JSON.stringify(session), 0o600);
}

export function loadSession(sessionFile) {
  try {
    if (!fs.existsSync(sessionFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearSession(sessionFile) {
  try {
    fs.rmSync(sessionFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function emptyState() {
  return { version: 1, cursor: 0, byPath: {}, byId: {}, folders: {} };
}

export function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) return emptyState();
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
    return {
      version: 1,
      cursor: Number(raw.cursor) || 0,
      byPath: raw.byPath && typeof raw.byPath === 'object' ? raw.byPath : {},
      byId: raw.byId && typeof raw.byId === 'object' ? raw.byId : {},
      folders: raw.folders && typeof raw.folders === 'object' ? raw.folders : {}
    };
  } catch {
    try {
      fs.renameSync(stateFile, `${stateFile}.bad-${Date.now()}`);
    } catch {
      /* sin permisos: seguimos con estado vacío */
    }
    return emptyState();
  }
}

export function saveState(stateFile, state) {
  writeFileAtomicSync(stateFile, JSON.stringify(state), 0o600);
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: el proceso existe pero es de otro usuario.
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Bloqueo de instancia única: `<dataDir>\sync\agent.lock` con `{pid,...}`.
 * Detecta bloqueos obsoletos (PID muerto) y los reemplaza.
 * Devuelve una función `release()`.
 */
export function acquireLock(paths) {
  ensureDirSync(paths.syncDir);
  const info = { pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() };
  if (fs.existsSync(paths.lockFile)) {
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(paths.lockFile, 'utf8'));
    } catch {
      previous = null;
    }
    if (previous && processIsAlive(Number(previous.pid)) && Number(previous.pid) !== process.pid) {
      throw new SyncError(
        'AGENTE_EN_EJECUCION',
        `Ya hay otro agente de sincronización en ejecución (PID ${previous.pid}). ` +
          `Si está seguro de que no corre, elimine ${paths.lockFile}.`,
        EXIT.ERROR
      );
    }
  }
  writeFileAtomicSync(paths.lockFile, JSON.stringify(info), 0o600);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      fs.rmSync(paths.lockFile, { force: true });
    } catch {
      /* noop */
    }
  };
  process.once('exit', release);
  return release;
}

// ---------------------------------------------------------------------------
// Registro rotativo (5 MB x 3), sin secretos
// ---------------------------------------------------------------------------

const REDACT_KEY = /token|password|passphrase|secret|authorization/i;

function redactFields(fields) {
  if (!fields || typeof fields !== 'object') return fields;
  const clean = {};
  for (const [key, value] of Object.entries(fields)) {
    if (REDACT_KEY.test(key)) continue;
    if (typeof value === 'string' && value.length > 200) clean[key] = `${value.slice(0, 200)}…`;
    else clean[key] = value;
  }
  return clean;
}

/** Crea un registrador de archivo rotativo (`sync.log`, `sync.log.1`, `sync.log.2`). */
export function createSyncLogger(options = {}) {
  const file = options.file || null;
  const verbose = Boolean(options.verbose);
  const echo = Boolean(options.echo);
  let size = 0;
  if (file) {
    try {
      ensureDirSync(path.dirname(file));
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
  }

  function rotate() {
    if (!file) return;
    try {
      const older = `${file}.2`;
      if (fs.existsSync(older)) fs.rmSync(older, { force: true });
      if (fs.existsSync(`${file}.1`)) fs.renameSync(`${file}.1`, older);
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`);
    } catch {
      /* si falla la rotación se sigue escribiendo en el archivo actual */
    }
  }

  function write(level, message, fields) {
    if (!verbose && level === 'debug') return;
    const clean = redactFields(fields);
    const suffix = clean && Object.keys(clean).length ? ' ' + JSON.stringify(clean) : '';
    const line = `${new Date().toISOString()} ${String(level).toUpperCase()} ${String(message)}${suffix}\n`;
    if (file) {
      try {
        const bytes = Buffer.byteLength(line);
        if (size + bytes > MAX_LOG_BYTES) {
          rotate();
          size = 0;
        }
        fs.appendFileSync(file, line, 'utf8');
        size += bytes;
      } catch {
        /* el registro nunca debe romper la sincronización */
      }
    }
    if (echo || level === 'warn' || level === 'error') {
      const stream = level === 'warn' || level === 'error' ? process.stderr : process.stdout;
      stream.write(line);
    }
  }

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields)
  };
}

/** Acepta un logger externo (objeto o función `(level, message, fields)`) o crea el de archivo. */
function makeLog(input, paths, verbose) {
  if (input && typeof input === 'object' && typeof input.info === 'function') return input;
  if (typeof input === 'function') {
    return {
      debug: (m, f) => input('debug', m, f),
      info: (m, f) => input('info', m, f),
      warn: (m, f) => input('warn', m, f),
      error: (m, f) => input('error', m, f)
    };
  }
  return createSyncLogger({ file: path.join(paths.syncDir, 'sync.log'), verbose, echo: Boolean(verbose) });
}

// ---------------------------------------------------------------------------
// Cliente HTTP (node:http/https, o fetchImpl para pruebas)
// ---------------------------------------------------------------------------

function makeResponse(status, headers, buffer) {
  return {
    status,
    headers: headers || {},
    buffer,
    text() {
      return buffer.toString('utf8');
    },
    json() {
      try {
        return JSON.parse(buffer.toString('utf8'));
      } catch {
        return null;
      }
    }
  };
}

function httpErrorFromResponse(method, requestPath, status, headers, buffer) {
  const text = buffer ? buffer.toString('utf8') : '';
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return new HttpError(method, requestPath, status, json, text);
}

function ensure2xx(response, method, requestPath) {
  if (response.status >= 200 && response.status < 300) return response;
  throw httpErrorFromResponse(method, requestPath, response.status, response.headers, response.buffer);
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/** Reintentos con backoff exponencial (250 ms, 1 s, 4 s). */
async function withRetry(task, options = {}) {
  const retries = options.retries === undefined ? RETRY_DELAYS.length : Number(options.retries);
  let attempt = 0;
  for (;;) {
    try {
      return await task(attempt);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : null;
      const retryable = status === null || isRetryableStatus(status);
      if (!retryable || attempt >= retries) throw err;
      const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
      if (options.log) {
        options.log.warn(
          `reintento ${attempt + 1}/${retries} de ${options.label || 'operación'} en ${delay} ms: ${
            err && err.message ? err.message : err
          }`
        );
      }
      await sleep(delay);
      attempt += 1;
    }
  }
}

function createNodeClient(config) {
  const base = new URL(config.serverUrl);
  const isTls = base.protocol === 'https:';
  const mod = isTls ? https : http;
  const basePath = base.pathname.replace(/\/+$/, '');
  const hostname = base.hostname.replace(/^\[|\]$/g, '');
  const port = Number(base.port || (isTls ? 443 : 80));
  let agent;

  if (isTls) {
    const agentOptions = { keepAlive: true, maxSockets: 4 };
    if (config.insecure) {
      agentOptions.rejectUnauthorized = false;
    } else if (config.caFile) {
      try {
        agentOptions.ca = fs.readFileSync(config.caFile);
      } catch (err) {
        throw new SyncError(
          'CERTIFICADO_NO_ENCONTRADO',
          `No se pudo leer el certificado CA ${config.caFile}: ${err.message}. ` +
            'Ejecute scripts/make-cert.ps1 o configure "caFile" correctamente.',
          EXIT.CONFIG
        );
      }
    }
    agent = new https.Agent(agentOptions);
  } else {
    agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  }

  function requestOptions(method, requestPath, headers, timeoutMs) {
    return {
      method,
      hostname,
      port,
      path: basePath + requestPath,
      headers,
      agent,
      timeout: timeoutMs || 60000
    };
  }

  function request(method, requestPath, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    let payload = null;
    if (options.json !== undefined) {
      payload = Buffer.from(JSON.stringify(options.json));
      headers['Content-Type'] = 'application/json';
    } else if (Buffer.isBuffer(options.body)) {
      payload = options.body;
    } else if (typeof options.body === 'string') {
      payload = Buffer.from(options.body);
    }
    if (payload) headers['Content-Length'] = String(payload.length);
    if (options.token) headers.Authorization = `Bearer ${options.token}`;

    return new Promise((resolve, reject) => {
      const req = mod.request(
        requestOptions(method, requestPath, headers, options.timeoutMs),
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_JSON_RESPONSE) {
              req.destroy(new Error('Respuesta del servidor demasiado grande'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => resolve(makeResponse(res.statusCode || 0, res.headers, Buffer.concat(chunks, size))));
          res.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error(`Tiempo de espera agotado (${method} ${requestPath})`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function download(requestPath, destination, options = {}) {
    const headers = { Accept: 'application/octet-stream', ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        requestOptions('GET', requestPath, headers, options.timeoutMs || 120000),
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () =>
              reject(
                httpErrorFromResponse('GET', requestPath, res.statusCode || 0, res.headers, Buffer.concat(chunks))
              )
            );
            res.on('error', reject);
            return;
          }
          const writeStream = fs.createWriteStream(destination, { flags: 'w', mode: 0o600 });
          pipelineAsync(res, writeStream).then(
            () => resolve({ status: res.statusCode, headers: res.headers }),
            (err) => reject(err)
          );
        }
      );
      req.on('timeout', () => req.destroy(new Error(`Tiempo de espera agotado descargando ${requestPath}`)));
      req.on('error', reject);
      req.end();
    });
  }

  return {
    kind: 'node',
    request,
    download,
    close() {
      try {
        agent.destroy();
      } catch {
        /* noop */
      }
    }
  };
}

function createFetchClient(config, fetchImpl) {
  const base = String(config.serverUrl).replace(/\/+$/, '');
  const buildUrl = (requestPath) => base + requestPath;

  async function request(method, requestPath, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    let body;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers['Content-Type'] = 'application/json';
    } else if (options.body !== undefined && options.body !== null) {
      body = options.body;
    }
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const res = await fetchImpl(buildUrl(requestPath), { method, headers, body, redirect: 'manual' });
    const buffer = Buffer.from(await res.arrayBuffer());
    const flatHeaders = {};
    res.headers.forEach((value, key) => {
      flatHeaders[String(key).toLowerCase()] = value;
    });
    return makeResponse(res.status, flatHeaders, buffer);
  }

  async function download(requestPath, destination, options = {}) {
    const headers = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const res = await fetchImpl(buildUrl(requestPath), { method: 'GET', headers });
    if (res.status < 200 || res.status >= 300) {
      const buffer = Buffer.from(await res.arrayBuffer());
      throw httpErrorFromResponse('GET', requestPath, res.status, {}, buffer);
    }
    const flatHeaders = {};
    res.headers.forEach((value, key) => {
      flatHeaders[String(key).toLowerCase()] = value;
    });
    if (!res.body) throw new Error(`Descarga sin cuerpo (${requestPath})`);
    await pipelineAsync(Readable.fromWeb(res.body), fs.createWriteStream(destination, { flags: 'w', mode: 0o600 }));
    return { status: res.status, headers: flatHeaders };
  }

  return { kind: 'fetch', request, download, close() {} };
}

/** Crea el cliente HTTP. `fetchImpl` permite inyectar `fetch` (usado en pruebas). */
export function createHttpClient(config, fetchImpl) {
  return fetchImpl ? createFetchClient(config, fetchImpl) : createNodeClient(config);
}

// ---------------------------------------------------------------------------
// Estado del motor de sincronización
// ---------------------------------------------------------------------------

function getFolderEntry(state, folderId) {
  if (folderId === null || folderId === undefined || folderId === '') return null;
  return state.folders[String(folderId)] || null;
}

function setFolderEntry(state, folderId, info) {
  state.folders[String(folderId)] = info;
}

function getById(state, fileId) {
  if (fileId === null || fileId === undefined) return null;
  return state.byId[String(fileId)] || null;
}

function folderIdForPath(state, relPath) {
  for (const [id, folder] of Object.entries(state.folders)) {
    if (folder && folder.path === relPath) return Number(id);
  }
  return null;
}

function setFileState(ctx, relPath, meta) {
  const state = ctx.state;
  const fileId = String(meta.fileId);
  const previous = state.byId[fileId];
  if (previous && previous.path && previous.path !== relPath) delete state.byPath[previous.path];
  for (const [candidate, entry] of Object.entries(state.byPath)) {
    if (String(entry.fileId) === fileId && candidate !== relPath) delete state.byPath[candidate];
  }
  state.byPath[relPath] = {
    fileId: Number(meta.fileId),
    version: Number(meta.version) || 1,
    sha256: meta.sha256 ? String(meta.sha256).toLowerCase() : null,
    size: Number(meta.size) || 0,
    mtimeMs: meta.mtimeMs === undefined || meta.mtimeMs === null ? null : Number(meta.mtimeMs),
    folderId: meta.folderId === undefined || meta.folderId === null ? null : Number(meta.folderId)
  };
  state.byId[fileId] = {
    path: relPath,
    version: Number(meta.version) || 1,
    sha256: meta.sha256 ? String(meta.sha256).toLowerCase() : null,
    size: Number(meta.size) || 0
  };
}

function extractServerFile(err) {
  if (!err || !err.json) return null;
  const j = err.json;
  const candidates = [
    j.serverFile,
    j.error && j.error.serverFile,
    j.error && j.error.extra && j.error.extra.serverFile,
    j.file
  ];
  for (const candidate of candidates) {
    if (candidate && candidate.id !== undefined) return candidate;
  }
  return null;
}

function describeError(err) {
  if (!err) return 'error desconocido';
  if (err instanceof HttpError) return err.message;
  return err.message || String(err);
}

// ---------------------------------------------------------------------------
// Cambios remotos
// ---------------------------------------------------------------------------

async function fetchRemoteChanges(ctx) {
  let guard = 0;
  let since = Number(ctx.state.cursor) || 0;
  for (;;) {
    guard += 1;
    if (guard > 500) {
      throw new SyncError('DEMASIADAS_PAGINAS', 'El servidor devolvió demasiadas páginas de cambios', EXIT.PARTIAL);
    }
    const requestPath = `/api/sync/changes?since=${encodeURIComponent(since)}&limit=500`;
    const res = ensure2xx(
      await ctx.client.request('GET', requestPath, { token: ctx.token }),
      'GET',
      '/api/sync/changes'
    );
    const body = res.json() || {};
    const changes = Array.isArray(body.changes) ? body.changes : [];
    ctx.changes.push(...changes);
    const pageStart = since;
    const cursor = Number(body.cursor);
    if (Number.isFinite(cursor) && cursor > since) {
      since = cursor;
      ctx.state.cursor = cursor;
    }
    if (!body.hasMore) break;
    if (!Number.isFinite(cursor) || cursor <= pageStart) {
      throw new SyncError('CURSOR_SIN_AVANCE', 'El cursor de cambios remotos no avanzó', EXIT.PARTIAL);
    }
  }
}

function applyFolderChanges(ctx) {
  const last = new Map();
  for (const change of ctx.changes) {
    if (change && change.kind === 'folder') last.set(String(change.id), change);
  }
  const upserts = [];
  ctx.folderDeletes = [];
  for (const change of last.values()) {
    if (change.action === 'delete') {
      const info = getFolderEntry(ctx.state, change.id);
      const rel = info ? info.path : null;
      if (rel) {
        for (const [id, folder] of Object.entries(ctx.state.folders)) {
          if (folder.path === rel || folder.path.startsWith(`${rel}/`)) delete ctx.state.folders[id];
        }
      }
      ctx.folderDeletes.push({ id: Number(change.id), path: rel, name: safeRemoteName(change.name) });
    } else {
      upserts.push(change);
    }
  }

  const pending = upserts.slice();
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const change = pending[index];
      const name = safeRemoteName(change.name);
      if (!name) {
        pending.splice(index, 1);
        ctx.addError(`carpeta remota ${change.id}: nombre inválido`);
        continue;
      }
      const parentId =
        change.parentId === undefined || change.parentId === null || change.parentId === ''
          ? null
          : Number(change.parentId);
      if (parentId !== null && !getFolderEntry(ctx.state, parentId)) continue;
      const parentPath = parentId === null ? '' : getFolderEntry(ctx.state, parentId).path;
      const folderPath = parentPath ? `${parentPath}/${name}` : name;
      setFolderEntry(ctx.state, change.id, { path: folderPath, name, parentId });
      pending.splice(index, 1);
      progress = true;
    }
  }
  for (const change of pending) {
    ctx.addError(`carpeta remota ${change.id}: padre ${change.parentId} desconocido`);
  }
}

function collectFileChanges(ctx) {
  const last = new Map();
  for (const change of ctx.changes) {
    if (change && change.kind === 'file') last.set(String(change.id), change);
  }
  ctx.fileUpserts = new Map();
  ctx.fileDeletes = [];
  ctx.remoteDeletedIds = new Set();
  for (const change of last.values()) {
    if (change.action === 'delete') {
      ctx.fileDeletes.push(change);
      ctx.remoteDeletedIds.add(Number(change.id));
    } else {
      ctx.fileUpserts.set(String(change.id), change);
    }
  }
}

/** Borrados remotos de carpetas: se borra/mueve el directorio local con cuidado. */
async function processRemoteFolderDeletes(ctx, treeBefore) {
  for (const deletion of ctx.folderDeletes) {
    const rel = deletion.path;
    if (!rel) continue;
    const abs = absFromRel(ctx.config.localDir, rel);
    const stat = await statOrNull(abs);
    const under = Object.keys(ctx.state.byPath).filter((candidate) => candidate === rel || candidate.startsWith(`${rel}/`));

    if (stat && stat.isDirectory()) {
      const changed = [];
      for (const candidate of under) {
        const entry = ctx.state.byPath[candidate];
        const local = treeBefore.files.get(candidate);
        if (!local || !entry) changed.push(candidate);
        else if (
          Number(entry.size) !== local.size ||
          (entry.mtimeMs !== null && Math.abs(Number(entry.mtimeMs) - local.mtimeMs) > 1)
        ) {
          changed.push(candidate);
        }
      }
      for (const candidate of treeBefore.files.keys()) {
        if ((candidate === rel || candidate.startsWith(`${rel}/`)) && !ctx.state.byPath[candidate]) {
          changed.push(candidate);
        }
      }

      if (ctx.dryRun) {
        ctx.summary.deletedLocal += Math.max(under.length, 1);
      } else if (changed.length === 0) {
        await fsp.rm(abs, { recursive: true, force: true });
        ctx.summary.deletedLocal += Math.max(under.length, 1);
      } else {
        const stamp = stampFor(new Date());
        let conflictRel = `_conflictos/${path.posix.basename(rel)} (conflicto ${sanitizeDevice(
          ctx.config.deviceName
        )} ${stamp})`;
        let attempt = 0;
        while (await exists(absFromRel(ctx.config.localDir, conflictRel))) {
          attempt += 1;
          conflictRel = `_conflictos/${path.posix.basename(rel)} (conflicto ${sanitizeDevice(
            ctx.config.deviceName
          )} ${stamp} ${attempt + 1})`;
        }
        const targetAbs = absFromRel(ctx.config.localDir, conflictRel);
        await ensureDir(path.dirname(targetAbs));
        await fsp.rename(abs, targetAbs);
        ctx.summary.conflicts += 1;
        ctx.log.warn('carpeta borrada en el servidor con cambios locales: se movió a _conflictos', { path: rel });
      }
    }

    // El servidor es la fuente de verdad: se olvida el estado de esa carpeta.
    for (const candidate of under) {
      const entry = ctx.state.byPath[candidate];
      delete ctx.state.byPath[candidate];
      if (entry) delete ctx.state.byId[String(entry.fileId)];
    }
  }
}

/** Borrados remotos de archivos: borra el local si no cambió; si cambió, lo conserva. */
async function processRemoteFileDeletes(ctx) {
  for (const change of ctx.fileDeletes) {
    const info = getById(ctx.state, change.id);
    if (!info) continue;
    const rel = info.path;
    const abs = absFromRel(ctx.config.localDir, rel);
    if (ctx.dryRun) {
      if (await exists(abs)) ctx.summary.deletedLocal += 1;
    } else {
      const stat = await statOrNull(abs);
      if (stat && stat.isFile()) {
        const localSha = await sha256File(abs).catch(() => null);
        if (localSha && info.sha256 && localSha === info.sha256) {
          await fsp.rm(abs, { force: true });
          ctx.summary.deletedLocal += 1;
        } else {
          const conflictRel = await nextConflictRel(ctx, rel);
          const targetAbs = absFromRel(ctx.config.localDir, conflictRel);
          await ensureDir(path.dirname(targetAbs));
          await fsp.rename(abs, targetAbs);
          ctx.summary.conflicts += 1;
          ctx.log.warn('archivo borrado en el servidor con cambios locales: se conservó una copia', { path: rel });
        }
      }
    }
    delete ctx.state.byPath[rel];
    delete ctx.state.byId[String(change.id)];
  }
}

// ---------------------------------------------------------------------------
// Descargas
// ---------------------------------------------------------------------------

async function downloadRemoteFile(ctx, remote, relPath, options = {}) {
  const abs = absFromRel(ctx.config.localDir, relPath);
  const tmp = `${abs}.np-tmp`;
  await ensureDir(path.dirname(abs));
  const requestPath = `/api/files/${encodeURIComponent(String(remote.id))}/download`;
  let lastError = null;

  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
    if (attempt > 0) await sleep(RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)]);
    try {
      const res = await ctx.client.download(requestPath, tmp, { token: ctx.token });
      const headerSha = String(
        (res.headers && (res.headers['x-np-sha256'] || res.headers['X-NP-SHA256'])) || ''
      ).toLowerCase();
      const expected = headerSha || (remote.sha256 ? String(remote.sha256).toLowerCase() : '');
      const got = await sha256File(tmp);
      if (!expected) {
        ctx.log.warn('descarga sin sha256 verificable; se confía en el servidor', { path: relPath });
      } else if (got !== expected) {
        throw new SyncError(
          'SHA_MISMATCH',
          `sha256 no coincide al descargar ${relPath} (esperado ${expected}, obtenido ${got})`,
          EXIT.PARTIAL
        );
      }
      const tmpStat = await fsp.stat(tmp);
      if (remote.size !== undefined && remote.size !== null && Number(remote.size) !== tmpStat.size) {
        throw new SyncError(
          'TAMANO_MISMATCH',
          `tamaño no coincide al descargar ${relPath} (esperado ${remote.size}, obtenido ${tmpStat.size})`,
          EXIT.PARTIAL
        );
      }
      await fsp.rename(tmp, abs);
      const finalStat = await fsp.stat(abs);
      if (options.previousPath && options.previousPath !== relPath) {
        await fsp.rm(absFromRel(ctx.config.localDir, options.previousPath), { force: true });
        delete ctx.state.byPath[options.previousPath];
      }
      setFileState(ctx, relPath, {
        fileId: remote.id,
        version: Number(remote.version) || 1,
        sha256: got,
        size: finalStat.size,
        mtimeMs: Math.floor(finalStat.mtimeMs),
        folderId: remote.parentId === undefined ? null : remote.parentId
      });
      return finalStat;
    } catch (err) {
      lastError = err;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (err instanceof HttpError && !isRetryableStatus(err.status)) break;
    }
  }
  throw lastError;
}

async function processDownloads(ctx) {
  for (const change of ctx.fileUpserts.values()) {
    try {
      const name = safeRemoteName(change.name);
      if (!name) {
        ctx.addError(`archivo remoto ${change.id}: nombre inválido`);
        continue;
      }
      const parentId =
        change.parentId === undefined || change.parentId === null || change.parentId === ''
          ? null
          : Number(change.parentId);
      const folderPath = ctx.folderPathFor(parentId);
      if (folderPath === null) {
        ctx.addError(`archivo remoto ${change.id}: carpeta ${parentId} desconocida`);
        continue;
      }
      const rel = folderPath ? `${folderPath}/${name}` : name;
      assertSafeRel(rel);
      const abs = absFromRel(ctx.config.localDir, rel);
      const version = Number(change.version) || 1;
      const applied = getById(ctx.state, change.id);
      if (applied && Number(applied.version) > version) continue; // cambio antiguo

      const localStat = await statOrNull(abs);

      // 1. (fileId, version) ya aplicado en la misma ruta: cambio repetido o
      //    subida propia reproducida por el feed. No hay nada que descargar.
      //    Si el archivo local ya no está, la fase de borrados decidirá
      //    (borrado local -> DELETE remoto).
      if (applied && applied.path === rel && Number(applied.version) === version) {
        ctx.fileUpserts.delete(String(change.id));
        continue;
      }

      // 2. El servidor movió el archivo sin subir versión: se mueve el local.
      if (applied && applied.path !== rel && Number(applied.version) === version) {
        if (ctx.dryRun) continue;
        const oldAbs = absFromRel(ctx.config.localDir, applied.path);
        await ensureDir(path.dirname(abs));
        if (localStat) {
          await fsp.rm(oldAbs, { force: true });
          setFileState(ctx, rel, {
            fileId: change.id,
            version,
            sha256: applied.sha256,
            size: applied.size,
            mtimeMs: Math.floor(localStat.mtimeMs),
            folderId: parentId
          });
        } else {
          const oldStat = await statOrNull(oldAbs);
          if (oldStat) {
            await fsp.rename(oldAbs, abs);
            const movedStat = await fsp.stat(abs);
            setFileState(ctx, rel, {
              fileId: change.id,
              version,
              sha256: applied.sha256,
              size: movedStat.size,
              mtimeMs: Math.floor(movedStat.mtimeMs),
              folderId: parentId
            });
          } else {
            await downloadRemoteFile(ctx, change, rel, {});
            ctx.summary.downloaded += 1;
          }
        }
        ctx.fileUpserts.delete(String(change.id));
        continue;
      }

      // 3. Cambio de versión: ¿el contenido local ya coincide?
      let localSha = null;
      if (localStat) localSha = await sha256File(abs);
      const remoteSha = change.sha256 ? String(change.sha256).toLowerCase() : null;
      if (localStat && localSha && remoteSha && localSha === remoteSha) {
        if (!ctx.dryRun) {
          if (applied && applied.path !== rel) {
            await fsp.rm(absFromRel(ctx.config.localDir, applied.path), { force: true });
          }
          setFileState(ctx, rel, {
            fileId: change.id,
            version,
            sha256: remoteSha,
            size: localStat.size,
            mtimeMs: Math.floor(localStat.mtimeMs),
            folderId: parentId
          });
        }
        ctx.fileUpserts.delete(String(change.id));
        continue;
      }

      const appliedEntry = applied ? ctx.state.byPath[applied.path] : null;
      const localChanged = Boolean(
        localStat &&
          appliedEntry &&
          appliedEntry.sha256 &&
          localSha &&
          localSha !== String(appliedEntry.sha256).toLowerCase()
      );
      const occupiedByUnknown = Boolean(localStat && !applied);

      if (localChanged || occupiedByUnknown) {
        ctx.summary.conflicts += 1;
        ctx.log.warn('conflicto: se conserva la versión local con nombre fechado', { path: rel });
        if (ctx.dryRun) {
          ctx.summary.downloaded += 1;
          continue;
        }
        const conflictRel = await nextConflictRel(ctx, rel);
        const targetAbs = absFromRel(ctx.config.localDir, conflictRel);
        await ensureDir(path.dirname(targetAbs));
        await fsp.rename(abs, targetAbs);
        if (appliedEntry) delete ctx.state.byPath[applied.path];
      }

      await downloadRemoteFile(ctx, change, rel, { previousPath: applied ? applied.path : null });
      ctx.fileUpserts.delete(String(change.id));
      ctx.summary.downloaded += 1;
    } catch (err) {
      ctx.addError(`descarga de ${change && change.name ? change.name : change.id}`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Subidas
// ---------------------------------------------------------------------------

async function findRemoteListing(ctx, parentId) {
  const requestPath = parentId === null || parentId === undefined ? '/api/files' : `/api/files?folderId=${encodeURIComponent(String(parentId))}`;
  const res = ensure2xx(await ctx.client.request('GET', requestPath, { token: ctx.token }), 'GET', requestPath);
  const body = res.json() || {};
  return Array.isArray(body.items) ? body.items : [];
}

async function findRemoteFolder(ctx, parentId, name) {
  const items = await findRemoteListing(ctx, parentId);
  const found = items.find((item) => item && item.kind === 'folder' && item.name === name);
  return found || null;
}

async function findRemoteFileByName(ctx, parentId, name) {
  const items = await findRemoteListing(ctx, parentId);
  const found = items.find((item) => item && item.kind === 'file' && item.name === name);
  return found || null;
}

/** Crea (si falta) la carpeta remota de una ruta relativa local y devuelve su id. */
async function ensureRemoteFolder(ctx, relPath) {
  if (!relPath) return null;
  const existing = folderIdForPath(ctx.state, relPath);
  if (existing !== null) return existing;
  const parentRel = parentOf(relPath);
  const parentId = parentRel ? await ensureRemoteFolder(ctx, parentRel) : null;
  const name = relPath.split('/').pop();
  const requestPath = '/api/files/folders';
  const body = { name };
  if (parentId !== null) body.parentId = parentId;
  const res = await ctx.client.request('POST', requestPath, { token: ctx.token, json: body });
  if (res.status === 409) {
    const found = await findRemoteFolder(ctx, parentId, name);
    if (found && found.id !== undefined) {
      setFolderEntry(ctx.state, found.id, { path: relPath, name, parentId });
      return found.id;
    }
    throw httpErrorFromResponse('POST', requestPath, res.status, res.headers, res.buffer);
  }
  ensure2xx(res, 'POST', requestPath);
  const payload = res.json() || {};
  const folder = payload.folder || payload;
  if (!folder || folder.id === undefined) {
    throw new SyncError('RESPUESTA_INVALIDA', 'POST /api/files/folders no devolvió carpeta', EXIT.PARTIAL);
  }
  setFolderEntry(ctx.state, folder.id, { path: relPath, name, parentId });
  ctx.summary.foldersCreated += 1;
  return folder.id;
}

/** Sube un archivo completo (init + trozos con reintentos + complete). */
async function uploadOne(ctx, relPath, abs, sha, info, options = {}) {
  const name = relPath.split('/').pop();
  const parentRel = parentOf(relPath);
  const folderId = await ensureRemoteFolder(ctx, parentRel);
  const initBody = { name, size: Number(info.size), sha256: sha };
  if (folderId !== null) initBody.folderId = folderId;
  const mime = mimeFor(name);
  if (mime) initBody.mime = mime;
  if (options.fileId !== null && options.fileId !== undefined) {
    initBody.fileId = Number(options.fileId);
    if (options.baseVersion !== null && options.baseVersion !== undefined) {
      initBody.baseVersion = Number(options.baseVersion);
    }
  }

  const initPath = '/api/files/upload/init';
  const initResponse = await withRetry(
    () => ctx.client.request('POST', initPath, { token: ctx.token, json: initBody }),
    { label: `init de ${relPath}`, log: ctx.log }
  );
  ensure2xx(initResponse, 'POST', initPath);
  const init = initResponse.json() || {};
  if (!init.uploadId) throw new SyncError('RESPUESTA_INVALIDA', `init de ${relPath} sin uploadId`, EXIT.PARTIAL);

  const chunkSize = Number(init.chunkSize) > 0 ? Number(init.chunkSize) : CHUNK_SIZE;
  const totalChunks =
    Number(init.totalChunks) > 0 ? Number(init.totalChunks) : Math.max(1, Math.ceil(Number(info.size) / chunkSize));
  const uploadId = String(init.uploadId);

  const handle = await fsp.open(abs, 'r');
  try {
    for (let index = 0; index < totalChunks; index += 1) {
      const start = index * chunkSize;
      const length = Math.max(0, Math.min(chunkSize, Number(info.size) - start));
      const buffer = Buffer.alloc(length);
      if (length > 0) await handle.read(buffer, 0, length, start);
      const chunkPath = `/api/files/upload/${encodeURIComponent(uploadId)}/chunks/${index}`;
      await withRetry(
        async () => {
          const res = await ctx.client.request('PUT', chunkPath, {
            token: ctx.token,
            body: buffer,
            headers: { 'Content-Type': 'application/octet-stream' },
            timeoutMs: 120000
          });
          if (res.status < 200 || res.status >= 300) {
            throw httpErrorFromResponse('PUT', chunkPath, res.status, res.headers, res.buffer);
          }
          return res;
        },
        { label: `trozo ${index + 1}/${totalChunks} de ${relPath}`, log: ctx.log }
      );
    }
  } finally {
    await handle.close();
  }

  const completePath = `/api/files/upload/${encodeURIComponent(uploadId)}/complete`;
  const completeResponse = await withRetry(
    () => ctx.client.request('POST', completePath, { token: ctx.token, json: {} }),
    { label: `complete de ${relPath}`, log: ctx.log }
  );
  if (completeResponse.status === 409) {
    throw httpErrorFromResponse('POST', completePath, completeResponse.status, completeResponse.headers, completeResponse.buffer);
  }
  ensure2xx(completeResponse, 'POST', completePath);
  const payload = completeResponse.json() || {};
  const file = payload.file;
  if (!file || file.id === undefined) {
    throw new SyncError('RESPUESTA_INVALIDA', `complete de ${relPath} no devolvió archivo`, EXIT.PARTIAL);
  }
  setFileState(ctx, relPath, {
    fileId: file.id,
    version: Number(file.version) || 1,
    sha256: file.sha256 ? String(file.sha256).toLowerCase() : sha,
    size: file.size === undefined ? Number(info.size) : Number(file.size),
    mtimeMs: info.mtimeMs,
    folderId: file.folderId === undefined ? folderId : file.folderId
  });
  return file;
}

/** Política de conflicto en subida: copia local fechada + recuperar el remoto. */
async function handleUploadConflict(ctx, relPath, abs, sha, info, err) {
  ctx.summary.conflicts += 1;
  ctx.log.warn('conflicto al subir: se guarda una copia local fechada y se reintenta como archivo nuevo', {
    path: relPath
  });
  if (ctx.dryRun) return;

  const serverFile = extractServerFile(err);
  const conflictRel = await nextConflictRel(ctx, relPath);
  const conflictAbs = absFromRel(ctx.config.localDir, conflictRel);
  const hadLocal = await exists(abs);
  if (hadLocal) {
    await ensureDir(path.dirname(conflictAbs));
    await fsp.rename(abs, conflictAbs);
  }
  delete ctx.state.byPath[relPath];
  for (const [id, entry] of Object.entries(ctx.state.byId)) {
    if (entry.path === relPath) delete ctx.state.byId[id];
  }

  const parentRel = parentOf(relPath);
  const parentId = parentRel ? await ensureRemoteFolder(ctx, parentRel) : null;
  let remote = serverFile;
  if (!remote) {
    try {
      remote = await findRemoteFileByName(ctx, parentId, relPath.split('/').pop());
    } catch (lookupError) {
      ctx.addError(`conflicto en ${relPath}: no se pudo consultar el archivo remoto`, lookupError);
    }
  }
  if (remote && remote.id !== undefined) {
    try {
      await downloadRemoteFile(
        ctx,
        {
          id: remote.id,
          version: remote.version,
          sha256: remote.sha256,
          size: remote.size,
          parentId: remote.folderId === undefined ? parentId : remote.folderId
        },
        relPath,
        {}
      );
      ctx.summary.downloaded += 1;
    } catch (downloadError) {
      ctx.addError(`descarga tras conflicto de ${relPath}`, downloadError);
    }
  } else {
    ctx.addError(`conflicto en ${relPath}: el servidor no devolvió el archivo canónico`);
  }

  if (hadLocal) {
    try {
      const conflictStat = await fsp.stat(conflictAbs);
      const conflictSha = await sha256File(conflictAbs);
      await uploadOne(
        ctx,
        conflictRel,
        conflictAbs,
        conflictSha,
        { size: conflictStat.size, mtimeMs: Math.floor(conflictStat.mtimeMs) },
        { fileId: null, baseVersion: null }
      );
      ctx.summary.uploaded += 1;
    } catch (uploadError) {
      ctx.addError(`subida de la copia de conflicto ${conflictRel}`, uploadError);
    }
  }
}

async function processUploads(ctx, tree) {
  const dirs = [...tree.dirs].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
  for (const dir of dirs) {
    if (ctx.dryRun) continue;
    try {
      await ensureRemoteFolder(ctx, dir);
    } catch (err) {
      ctx.addError(`carpeta local ${dir}`, err);
    }
  }

  const files = [...tree.files.keys()].sort();
  for (const rel of files) {
    try {
      const info = tree.files.get(rel);
      const entry = ctx.state.byPath[rel];
      const entryAlive = Boolean(entry && !ctx.remoteDeletedIds.has(Number(entry.fileId)));
      if (
        entryAlive &&
        Number(entry.size) === info.size &&
        entry.mtimeMs !== null &&
        entry.mtimeMs !== undefined &&
        Math.abs(Number(entry.mtimeMs) - info.mtimeMs) <= 1
      ) {
        continue; // sin cambios aparentes
      }
      const abs = absFromRel(ctx.config.localDir, rel);
      const sha = await sha256File(abs);
      if (entryAlive && entry.sha256 && String(entry.sha256).toLowerCase() === sha) {
        entry.size = info.size;
        entry.mtimeMs = info.mtimeMs;
        continue; // solo cambió el mtime
      }
      if (ctx.dryRun) {
        ctx.summary.uploaded += 1;
        continue;
      }
      const fileId = entryAlive ? entry.fileId : null;
      const baseVersion = entryAlive ? Number(entry.version) || 1 : null;
      try {
        await uploadOne(ctx, rel, abs, sha, info, { fileId, baseVersion });
        ctx.summary.uploaded += 1;
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) await handleUploadConflict(ctx, rel, abs, sha, info, err);
        else throw err;
      }
    } catch (err) {
      ctx.addError(`archivo local ${rel}`, err);
    }
  }
}

/** Archivos que desaparecieron localmente → DELETE remoto (a papelera). */
async function processLocalDeletes(ctx, tree) {
  for (const rel of Object.keys(ctx.state.byPath)) {
    const entry = ctx.state.byPath[rel];
    if (!entry) continue;
    const fileId = String(entry.fileId);
    if (ctx.remoteDeletedIds.has(Number(entry.fileId))) {
      delete ctx.state.byPath[rel];
      delete ctx.state.byId[fileId];
      continue;
    }
    if (ctx.fileUpserts.has(fileId)) continue; // cambio remoto pendiente: no borrar
    if (tree.files.has(rel)) continue;
    if (ctx.dryRun) {
      ctx.summary.deletedRemote += 1;
      continue;
    }
    const requestPath = `/api/files/${encodeURIComponent(fileId)}`;
    try {
      const res = await ctx.client.request('DELETE', requestPath, { token: ctx.token });
      if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
        throw httpErrorFromResponse('DELETE', requestPath, res.status, res.headers, res.buffer);
      }
      delete ctx.state.byPath[rel];
      delete ctx.state.byId[fileId];
      ctx.summary.deletedRemote += 1;
    } catch (err) {
      ctx.addError(`borrado remoto de ${rel}`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Pasada de sincronización
// ---------------------------------------------------------------------------

function emptySummary(cursor = 0) {
  return {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    conflicts: 0,
    foldersCreated: 0,
    errors: [],
    cursor,
    aborted: false
  };
}

function createContext({ config, paths, state, token, client, log, dryRun, summary }) {
  const ctx = {
    config,
    paths,
    state,
    token,
    client,
    log,
    dryRun,
    summary,
    changes: [],
    fileUpserts: new Map(),
    fileDeletes: [],
    folderDeletes: [],
    remoteDeletedIds: new Set(),
    folderPathFor(folderId) {
      if (folderId === null || folderId === undefined || folderId === '') return '';
      const folder = getFolderEntry(state, folderId);
      return folder ? folder.path : null;
    },
    addError(label, err) {
      const message = err ? `${label}: ${describeError(err)}` : label;
      summary.errors.push(message);
      log.error(message);
      if (summary.errors.length >= MAX_ERRORS) {
        throw new SyncError(
          'DEMASIADOS_ERRORES',
          `Se abortó la pasada tras ${summary.errors.length} errores`,
          EXIT.PARTIAL
        );
      }
    }
  };
  return ctx;
}

/**
 * Una pasada completa de sincronización.
 *
 * @param {object} options
 * @param {object} options.config        configuración (o resultado de loadSyncConfig)
 * @param {Function} [options.fetchImpl] implementación fetch alternativa (pruebas)
 * @param {object|Function} [options.log] registrador externo
 * @param {boolean} [options.dryRun]     simula sin efectos secundarios
 * @returns {Promise<{uploaded:number,downloaded:number,deletedLocal:number,
 *   deletedRemote:number,conflicts:number,errors:string[]}>}
 */
export async function syncOnce(options = {}) {
  const config = normalizeConfig(options.config || {});
  const paths = resolveSyncPaths(config);
  const dryRun = options.dryRun === undefined ? config.dryRun : Boolean(options.dryRun);
  const log = makeLog(options.log, paths, Boolean(options.verbose || config.verbose));
  const state = loadState(paths.stateFile);
  const session = loadSession(paths.sessionFile);
  const token = config.token || (session && session.token);
  if (!token) {
    throw new SyncError(
      'SIN_SESION',
      'No hay sesión guardada. Ejecute: sync-agent login (y vuelva a intentarlo).',
      EXIT.AUTH
    );
  }
  if (session && session.expiresAt && Number(session.expiresAt) < Date.now()) {
    throw new SyncError('SESION_CADUCADA', 'La sesión guardada caducó. Ejecute: sync-agent login', EXIT.AUTH);
  }

  const summary = emptySummary(Number(state.cursor) || 0);
  const startedAt = Date.now();
  if (!dryRun) await ensureDir(config.localDir);
  const client = createHttpClient(config, options.fetchImpl);
  const ctx = createContext({ config, paths, state, token, client, log, dryRun, summary });
  const previousCursor = Number(state.cursor) || 0;

  try {
    await fetchRemoteChanges(ctx);
    collectFileChanges(ctx);
    applyFolderChanges(ctx);

    const treeBefore = await scanLocalTree(config.localDir, config.excludes);
    await processRemoteFolderDeletes(ctx, treeBefore);
    await processRemoteFileDeletes(ctx);
    await processDownloads(ctx);

    const treeAfter = await scanLocalTree(config.localDir, config.excludes);
    await processUploads(ctx, treeAfter);
    await processLocalDeletes(ctx, treeAfter);

    if (summary.errors.length > 0) state.cursor = previousCursor; // reintentar cambios la próxima pasada
    if (!dryRun) saveState(paths.stateFile, state);
  } catch (err) {
    if (summary.errors.length > 0) state.cursor = previousCursor;
    if (!dryRun) {
      try {
        saveState(paths.stateFile, state);
      } catch {
        /* si no se puede guardar el estado no rompemos el reporte del error */
      }
    }
    summary.aborted = true;
    summary.errors.push(err && err.message ? err.message : String(err));
    summary.durationMs = Date.now() - startedAt;
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { summary });
  } finally {
    if (client && typeof client.close === 'function') client.close();
  }

  summary.cursor = Number(state.cursor) || 0;
  summary.durationMs = Date.now() - startedAt;
  log.info('pasada de sincronización completada', {
    uploaded: summary.uploaded,
    downloaded: summary.downloaded,
    deletedLocal: summary.deletedLocal,
    deletedRemote: summary.deletedRemote,
    conflicts: summary.conflicts,
    errors: summary.errors.length,
    cursor: summary.cursor
  });
  return summary;
}

/**
 * Vigilancia continua: una pasada inicial, `fs.watch(dir, {recursive:true})` con
 * debounce de 1,5 s, escaneo completo cada 5 min y cierre limpio al abortar.
 */
export async function watchLoop(options = {}) {
  const config = normalizeConfig(options.config || {});
  const paths = resolveSyncPaths(config);
  const log = makeLog(options.log, paths, Boolean(options.verbose || config.verbose));
  const signal = options.signal || null;
  const fullScanMs = Number(options.fullScanMs) > 0 ? Number(options.fullScanMs) : 5 * 60 * 1000;
  const debounceMs = Number(options.debounceMs) > 0 ? Number(options.debounceMs) : 1500;

  let stopped = false;
  let running = false;
  let watcher = null;
  let debounceTimer = null;
  let stopResolve = null;
  const stoppedPromise = new Promise((resolve) => {
    stopResolve = resolve;
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* noop */
      }
      watcher = null;
    }
    if (stopResolve) stopResolve();
  };

  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  }

  async function runPass(reason) {
    if (stopped || running) return null;
    running = true;
    try {
      const summary = await syncOnce({
        config,
        fetchImpl: options.fetchImpl,
        log,
        dryRun: options.dryRun
      });
      if (typeof options.onPass === 'function') options.onPass(summary, null);
      log.info('pasada completada', { reason, uploaded: summary.uploaded, downloaded: summary.downloaded });
      return summary;
    } catch (err) {
      log.error(`pasada fallida: ${describeError(err)}`, { reason });
      if (typeof options.onPass === 'function') options.onPass(null, err);
      return null;
    } finally {
      running = false;
    }
  }

  await runPass('inicio');

  const schedulePass = (reason) => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runPass(reason);
    }, debounceMs);
    if (debounceTimer.unref) debounceTimer.unref();
  };

  try {
    watcher = fs.watch(config.localDir, { recursive: true }, (eventType, filename) => {
      if (filename) {
        const rel = toPosixRel(String(filename));
        if (rel && isExcluded(rel, config.excludes)) return;
      }
      schedulePass('cambio local');
    });
    watcher.on('error', (err) => {
      log.warn(`fs.watch falló (${err.message}); se usará sondeo periódico`);
      try {
        watcher.close();
      } catch {
        /* noop */
      }
      watcher = null;
    });
  } catch (err) {
    log.warn(`fs.watch no disponible (${err.message}); se usará sondeo periódico`);
    watcher = null;
  }

  const fullScanTimer = setInterval(() => {
    void runPass('escaneo completo');
  }, fullScanMs);
  if (fullScanTimer.unref) fullScanTimer.unref();

  const pollTimer = watcher
    ? null
    : setInterval(() => {
        void runPass('sondeo');
      }, Math.max(10, Number(config.intervalSec) || 60) * 1000);
  if (pollTimer && pollTimer.unref) pollTimer.unref();

  if (stopped) stop();
  await stoppedPromise;
  clearInterval(fullScanTimer);
  if (pollTimer) clearInterval(pollTimer);
  log.info('agente detenido');
  return { stopped: true };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printHelp() {
  const text = [
    '',
    'Agente de sincronización de Nube Privada (cero dependencias).',
    '',
    'Uso:',
    '  node sync/sync-agent.js login     inicia sesión y guarda un token revocable',
    '  node sync/sync-agent.js sync      ejecuta una pasada de sincronización',
    '  node sync/sync-agent.js watch     vigila la carpeta continuamente',
    '  node sync/sync-agent.js status    muestra el estado local (sin red)',
    '  node sync/sync-agent.js logout    revoca el token y borra la sesión de este equipo',
    '  node sync/sync-agent.js help      muestra esta ayuda',
    '',
    'Opciones:',
    '  --config <ruta>   archivo de configuración (por defecto <dataDir>/sync/config.json)',
    '  --data-dir <dir>  dataDir alternativo (por defecto %LOCALAPPDATA%\\NubePrivada)',
    '  --once            alias de "sync" (una sola pasada)',
    '  --verbose         registra con detalle (sin secretos)',
    '  --dry-run         simula la pasada sin subir, descargar ni borrar',
    '  --insecure        SOLO pruebas: no valida el certificado TLS del servidor',
    '',
    'La configuración y el token viven en <dataDir>\\sync\\. Nunca se guarda la contraseña.',
    ''
  ].join('\n');
  process.stdout.write(text);
}

export function parseArgs(argv = []) {
  const parsed = {
    command: null,
    configPath: null,
    dataDir: null,
    once: false,
    verbose: false,
    dryRun: false,
    insecure: false,
    help: false,
    unknown: []
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--config' || arg === '-c') {
      parsed.configPath = argv[++index] || null;
    } else if (arg === '--data-dir') {
      parsed.dataDir = argv[++index] || null;
    } else if (arg === '--once') {
      parsed.once = true;
    } else if (arg === '--verbose' || arg === '-v') {
      parsed.verbose = true;
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--insecure') {
      parsed.insecure = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg.startsWith('-')) {
      parsed.unknown.push(arg);
    } else if (!parsed.command) {
      parsed.command = arg;
    } else {
      parsed.unknown.push(arg);
    }
  }
  return parsed;
}

/**
 * Lector de consola con una única interfaz de readline para toda la sesión de
 * preguntas. Mantiene una cola de líneas ya recibidas, de modo que funciona
 * igual en una consola interactiva y con stdin redirigido (scripts/tareas).
 * `secret()` no muestra lo escrito cuando hay terminal.
 */
function createPrompt() {
  const input = process.stdin;
  const output = process.stdout;
  const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY) });
  const bufferedLines = [];
  const waiters = [];
  let closed = false;
  let muted = false;
  const baseWrite = typeof rl._writeToOutput === 'function' ? rl._writeToOutput.bind(rl) : null;
  rl._writeToOutput = (text) => {
    if (muted) return;
    if (baseWrite) baseWrite(text);
    else output.write(text);
  };
  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(String(line));
    else bufferedLines.push(String(line));
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()('');
  });
  const nextLine = () => {
    if (bufferedLines.length > 0) return Promise.resolve(bufferedLines.shift());
    if (closed) return Promise.resolve('');
    return new Promise((resolve) => waiters.push(resolve));
  };
  return {
    async ask(question) {
      output.write(question);
      muted = false;
      return nextLine();
    },
    async secret(question) {
      output.write(question);
      muted = true;
      try {
        return await nextLine();
      } finally {
        muted = false;
        output.write('\n');
      }
    },
    close() {
      muted = false;
      try {
        rl.close();
      } catch {
        /* noop */
      }
    }
  };
}

function applyCliOverrides(config, args) {
  config.verbose = config.verbose || Boolean(args.verbose);
  config.dryRun = config.dryRun || Boolean(args.dryRun);
  config.insecure = config.insecure || Boolean(args.insecure);
  return config;
}

function printSummary(summary) {
  const line =
    `Resumen: subidos=${summary.uploaded} descargados=${summary.downloaded} ` +
    `borradosRemotos=${summary.deletedRemote} borradosLocales=${summary.deletedLocal} ` +
    `conflictos=${summary.conflicts} carpetasCreadas=${summary.foldersCreated} ` +
    `errores=${summary.errors.length} cursor=${summary.cursor}`;
  process.stdout.write(`${line}\n`);
  for (const error of summary.errors) process.stderr.write(`  - ${error}\n`);
}

async function cmdLogin(args) {
  const config = applyCliOverrides(
    loadSyncConfig({ configPath: args.configPath, dataDir: args.dataDir }),
    args
  );
  const paths = resolveSyncPaths(config);
  await ensureDir(paths.syncDir);
  const configExists = fs.existsSync(paths.configFile);
  const prompt = createPrompt();
  let password = null;
  try {
    if (!configExists) {
      const answer = (await prompt.ask(`URL del servidor [${config.serverUrl}]: `)).trim();
      if (answer) {
        const normalized = normalizeConfig({
          ...config,
          serverUrl: answer.replace(/\/+$/, ''),
          dataDir: paths.dataDir
        });
        Object.assign(config, normalized);
      }
    }
    const username = (await prompt.ask('Usuario: ')).trim();
    if (!username) throw new SyncError('USO', 'El usuario es obligatorio', EXIT.USAGE);
    password = await prompt.secret('Contraseña: ');
    if (!password) throw new SyncError('USO', 'La contraseña es obligatoria', EXIT.USAGE);

    const client = createHttpClient(config, null);
    try {
      let response = await client.request('POST', '/api/auth/token', { json: { username, password } });
      const firstBody = response.json() || {};
      const code = firstBody.error && firstBody.error.code;
      if (
        (response.status === 401 || response.status === 400) &&
        (code === '2FA_REQUIRED' || code === 'TWO_FACTOR_REQUIRED')
      ) {
        const totpCode = (await prompt.ask('Código 2FA: ')).trim();
        response = await client.request('POST', '/api/auth/token', { json: { username, password, totpCode } });
      }
      if (response.status < 200 || response.status >= 300) {
        throw httpErrorFromResponse('POST', '/api/auth/token', response.status, response.headers, response.buffer);
      }
      const body = response.json() || {};
      if (!body.token) throw new SyncError('RESPUESTA_INVALIDA', 'El servidor no devolvió un token', EXIT.PARTIAL);
      saveSession(paths.sessionFile, {
        token: String(body.token),
        expiresAt: Number(body.expiresAt) || Date.now() + 90 * 24 * 60 * 60 * 1000,
        user: body.user || { username }
      });
      saveSyncConfig(config, paths.configFile);
      process.stdout.write(
        `Sesión iniciada como ${username}.\n` +
          `  configuración: ${paths.configFile}\n` +
          `  sesión:        ${paths.sessionFile} (modo restringido)\n` +
          `  servidor:      ${config.serverUrl}\n` +
          `  carpeta local: ${config.localDir}\n`
      );
      return EXIT.OK;
    } finally {
      if (typeof client.close === 'function') client.close();
    }
  } finally {
    password = null;
    prompt.close();
  }
}

async function cmdStatus(args) {
  const config = applyCliOverrides(
    loadSyncConfig({ configPath: args.configPath, dataDir: args.dataDir }),
    args
  );
  const paths = resolveSyncPaths(config);
  const session = loadSession(paths.sessionFile);
  const state = loadState(paths.stateFile);
  const user = session && session.user && session.user.username ? session.user.username : '(sin sesión)';
  const expires = session && session.expiresAt ? new Date(Number(session.expiresAt)).toISOString() : '—';
  const expired = Boolean(session && session.expiresAt && Number(session.expiresAt) < Date.now());
  process.stdout.write(
    [
      `Configuración : ${paths.configFile}${fs.existsSync(paths.configFile) ? '' : ' (no existe todavía)'}`,
      `Servidor      : ${config.serverUrl}`,
      `Carpeta local : ${config.localDir}`,
      `Dispositivo   : ${config.deviceName}`,
      `Sesión        : ${user}${expired ? ' (CADUCADA)' : ''}`,
      `Token caduca  : ${expires}`,
      `Estado        : ${Object.keys(state.byPath).length} archivos, cursor=${state.cursor}`,
      `Bloqueo       : ${fs.existsSync(paths.lockFile) ? 'presente' : 'libre'}`,
      `Registro      : ${paths.logFile}`
    ].join('\n') + '\n'
  );
  return EXIT.OK;
}

async function cmdLogout(args) {
  const config = applyCliOverrides(
    loadSyncConfig({ configPath: args.configPath, dataDir: args.dataDir }),
    args
  );
  const paths = resolveSyncPaths(config);
  const session = loadSession(paths.sessionFile);
  if (session) {
    const client = createHttpClient(config, null);
    try {
      await client.request('POST', '/api/auth/logout', { token: session.token }).catch(() => null);
    } finally {
      if (typeof client.close === 'function') client.close();
    }
  }
  clearSession(paths.sessionFile);
  process.stdout.write('Sesión local eliminada');
  process.stdout.write(session ? ' (token revocado en el servidor).\n' : '.\n');
  return EXIT.OK;
}

async function cmdSync(args, watchMode) {
  const config = applyCliOverrides(
    loadSyncConfig({ configPath: args.configPath, dataDir: args.dataDir }),
    args
  );
  if (!fs.existsSync(config.localDir)) await ensureDir(config.localDir);
  const paths = resolveSyncPaths(config);
  const release = acquireLock(paths);
  try {
    if (watchMode) {
      const controller = new AbortController();
      const onSigint = () => {
        process.stderr.write('\nDeteniendo el agente… (Ctrl+C de nuevo fuerza la salida)\n');
        controller.abort();
        process.once('SIGINT', () => process.exit(130));
      };
      process.once('SIGINT', onSigint);
      const log = createSyncLogger({
        file: paths.logFile,
        verbose: Boolean(config.verbose),
        echo: Boolean(config.verbose)
      });
      try {
        await watchLoop({
          config,
          log,
          signal: controller.signal,
          onPass: (summary, err) => {
            if (summary) printSummary(summary);
            else if (err) process.stderr.write(`Pasada fallida: ${describeError(err)}\n`);
          }
        });
      } finally {
        process.removeListener('SIGINT', onSigint);
      }
      return EXIT.OK;
    }

    let summary;
    try {
      summary = await syncOnce({ config });
    } catch (err) {
      if (err && err.summary) printSummary(err.summary);
      return err && err.exitCode ? err.exitCode : EXIT.ERROR;
    }
    if (summary) printSummary(summary);
    return summary && summary.errors.length ? EXIT.PARTIAL : EXIT.OK;
  } finally {
    release();
  }
}

/** Punto de entrada del CLI. Devuelve el código de salida. */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  try {
    if (args.help || !args.command || args.command === 'help') {
      printHelp();
      return EXIT.OK;
    }
    if (args.unknown.length > 0) {
      process.stderr.write(`Opción no reconocida: ${args.unknown.join(' ')}\n`);
      printHelp();
      return EXIT.USAGE;
    }
    switch (args.command) {
      case 'login':
        return await cmdLogin(args);
      case 'sync':
      case 'watch':
        return await cmdSync(args, args.command === 'watch' && !args.once);
      case 'status':
        return await cmdStatus(args);
      case 'logout':
        return await cmdLogout(args);
      default:
        process.stderr.write(`Comando desconocido: ${args.command}\n`);
        printHelp();
        return EXIT.USAGE;
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      process.stderr.write('Sesión no válida o caducada. Ejecute: node sync/sync-agent.js login\n');
    }
    process.stderr.write(`ERROR: ${describeError(err)}\n`);
    if (args.verbose && err && err.stack) process.stderr.write(`${err.stack}\n`);
    return err && err.exitCode ? err.exitCode : EXIT.ERROR;
  }
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`ERROR FATAL: ${err && err.stack ? err.stack : err}\n`);
      process.exitCode = EXIT.ERROR;
    }
  );
}


