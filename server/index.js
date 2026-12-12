// Arranque del servidor de la Nube Privada.
import http from 'node:http';
import https from 'node:https';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureDirs, loadConfig, VERSION } from './config.js';
import { getSetting, openDb, setSetting } from './db.js';
import * as crypto from './crypto.js';
import * as util from './util.js';
import * as storage from './storage.js';
import * as files from './files.js';
import * as shares from './shares.js';
import * as auth from './auth.js';
import * as audit from './audit.js';
import * as admin from './admin.js';
import * as ratelimit from './ratelimit.js';
import { createApp } from './app.js';

const config = loadConfig({ dataDir: process.env.NP_DATA_DIR || undefined });
ensureDirs(config);
const logger = util.createLogger(config);

let db;
try {
  const keys = crypto.initKeys(config.paths.masterKey);
  if (keys.created) logger.info('llave maestra creada', { path: config.paths.masterKey });
  db = openDb(config.paths.dbFile, { defaultQuotaBytes: config.defaultQuotaBytes });
  const check = crypto.keyCheck();
  const stored = getSetting(db, 'key_check');
  if (!stored) {
    setSetting(db, 'key_check', check);
  } else if (stored !== check) {
    throw new Error('La llave maestra no corresponde a esta base de datos. Restaure la llave original o la copia de seguridad completa.');
  }
  storage.initStorage(config);
} catch (err) {
  logger.error('no se pudo inicializar el servidor', { message: err.message });
  process.exit(1);
}

const services = { auth, files, shares, admin, storage, crypto, db, util, config, audit, ratelimit };
const app = createApp({ config, db, services, logger });

function tlsOptions() {
  const { pfxPath, pfxPassphrasePath, certPath, keyPath } = config.tls;
  if (existsSync(pfxPath) && existsSync(pfxPassphrasePath)) {
    const passphrase = readFileSync(pfxPassphrasePath, 'utf8').trim();
    return {
      pfx: readFileSync(pfxPath),
      passphrase,
      minVersion: 'TLSv1.2',
      honorCipherOrder: true
    };
  }
  if (existsSync(certPath) && existsSync(keyPath)) {
    return {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
      minVersion: 'TLSv1.2',
      honorCipherOrder: true
    };
  }
  throw new Error(
    'No hay certificado TLS. Ejecute scripts/make-cert.ps1, o defina tls.certPath y tls.keyPath en config.json, o arranque con NP_TLS=0 solo para pruebas locales.'
  );
}

let server;
try {
  if (config.tls.enabled === false) {
    server = http.createServer(app);
    logger.warn('TLS DESACTIVADO: solo para pruebas locales en 127.0.0.1. No exponga este puerto a la red.');
  } else {
    server = https.createServer(tlsOptions(), app);
  }
} catch (err) {
  logger.error('TLS mal configurado', { message: err.message });
  process.exit(1);
}

// 5 minutos por peticion: suficiente para un trozo de 1 MiB en una red lenta y
// evita que una conexion lenta mantenga el socket abierto indefinidamente.
server.requestTimeout = 300_000;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;
server.maxConnections = 512;

server.on('clientError', (err, socket) => {
  if (!socket.writable || socket.destroyed) return;
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.error(`El puerto ${config.port} ya esta en uso. Cierre el otro proceso o cambie el puerto en config.json.`, {});
  } else {
    logger.error('error del servidor', { message: err.message, code: err.code });
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const addr = server.address();
  const scheme = config.tls.enabled === false ? 'http' : 'https';
  const port = addr && typeof addr === 'object' ? addr.port : config.port;
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND status = 'active'").get();
  const banner = [
    '',
    `  ${config.instanceName} v${VERSION}`,
    `  Servidor escuchando en ${scheme}://${host}:${port}`,
    `  Directorio de datos: ${config.dataDir}`,
    `  Administradores activos: ${admins.n}`,
    ''
  ].join('\n');
  process.stdout.write(banner + '\n');
  logger.info('servidor iniciado', { scheme, host, port, dataDir: config.dataDir });
  if (!admins.n) {
    logger.warn('No hay administradores: cree uno con "node server/cli.js create-user --username <usuario> --admin"');
  }
  try {
    mkdirSync(path.join(config.dataDir, 'run'), { recursive: true });
    writeFileSync(path.join(config.dataDir, 'run', 'server.pid'), String(process.pid));
  } catch (err) {
    logger.warn('no se pudo escribir server.pid', { message: err.message });
  }
});

// ---------- Limpieza periodica ----------
function housekeeping() {
  const now = Date.now();
  // Subidas caducadas
  const uploads = db.prepare('SELECT id FROM uploads WHERE expires_at < ?').all(now);
  for (const u of uploads) {
    try {
      storage.removeUpload(config, u.id);
      db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id);
    } catch (err) {
      logger.warn('no se pudo limpiar subida', { id: u.id, message: err.message });
    }
  }
  // Sesiones caducadas o revocadas hace mas de 7 dias
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM sessions WHERE revoked_at IS NOT NULL AND revoked_at < ?').run(now - 7 * 86400_000);

  // Papelera: retencion. Ojo: los archivos en papelera NO cuentan en la cuota
  // (se descuenta al enviarlos a la papelera y se devuelve al restaurarlos), por eso
  // aqui no se vuelve a ajustar used_bytes.
  const cutoff = now - config.trashRetentionDays * 86400_000;
  const deadFiles = db.prepare("SELECT id, user_id, uid, size FROM files WHERE state = 'deleted' AND deleted_at < ?").all(cutoff);
  for (const f of deadFiles) {
    try {
      const versions = db.prepare('SELECT version FROM file_versions WHERE file_id = ?').all(f.id);
      for (const v of versions) storage.removeBlob(config, f.uid, v.version);
      db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
      logger.info('archivo purgado de papelera', { fileId: f.id, bytes: f.size });
    } catch (err) {
      logger.warn('no se pudo purgar archivo', { fileId: f.id, message: err.message });
    }
  }
  // Carpetas caducadas en papelera: purgar archivos restantes en su interior y luego la carpeta.
  // Solo se eliminan carpetas sin archivos activos dentro (esas se conservan por seguridad).
  const deadFolders = db.prepare("SELECT id, user_id FROM folders WHERE state = 'deleted' AND deleted_at < ?").all(cutoff);
  for (const folder of deadFolders) {
    const activeInside = db.prepare(`
      WITH RECURSIVE sub(id) AS (
        SELECT ?
        UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
      )
      SELECT COUNT(*) AS n FROM files JOIN sub ON files.folder_id = sub.id WHERE files.state = 'active'
    `).get(folder.id);
    if (activeInside.n > 0) {
      logger.warn('carpeta en papelera con archivos activos: se conserva', { folderId: folder.id });
      continue;
    }
    const inside = db.prepare(`
      WITH RECURSIVE sub(id) AS (
        SELECT ?
        UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
      )
      SELECT files.id AS id, files.user_id AS user_id, files.uid AS uid, files.size AS size
      FROM files JOIN sub ON files.folder_id = sub.id
    `).all(folder.id);
    for (const f of inside) {
      const versions = db.prepare('SELECT version FROM file_versions WHERE file_id = ?').all(f.id);
      for (const v of versions) storage.removeBlob(config, f.uid, v.version);
      db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
    }
    db.prepare('DELETE FROM folders WHERE id = ?').run(folder.id);
  }
  // Temporales viejos
  cleanupTmp(config.paths.tmp, now - 24 * 3600_000);
  ratelimit.sweep();
}

function cleanupTmp(dir, olderThan) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      const st = statSync(full);
      if (st.mtimeMs < olderThan) rmSync(full, { recursive: true, force: true });
    } catch {
      /* ignorar */
    }
  }
}

const housekeepingTimer = setInterval(() => {
  try {
    housekeeping();
  } catch (err) {
    logger.error('error en limpieza periodica', { message: err.message });
  }
}, 10 * 60 * 1000);
housekeepingTimer.unref();

// ---------- Apagado ordenado ----------
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('apagando servidor', { signal });
  clearInterval(housekeepingTimer);
  server.close(() => {
    try { db.close(); } catch { /* ya cerrada */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  logger.error('excepcion no controlada', { message: err.message, stack: err.stack });
});
process.on('unhandledRejection', (err) => {
  logger.error('promesa rechazada sin manejar', { message: err && err.message, stack: err && err.stack });
});

export { app, server };
