#!/usr/bin/env node
// CLI de administracion de la Nube Privada: inicializacion, usuarios, diagnostico y copias de seguridad cifradas.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync,
  statSync, unlinkSync, writeFileSync, writeSync
} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ensureDirs, loadConfig, VERSION } from './config.js';
import { openDb } from './db.js';
import * as crypto from './crypto.js';
import { validatePassword, validateUsername } from './util.js';
import * as audit from './audit.js';

const BACKUP_MAGIC = Buffer.from('NPBACKUP1\n', 'utf8');
const BACKUP_VERSION = 1;
const EXCLUDE_DIRS = new Set(['tmp', 'uploads', 'logs', 'run', 'backups']);
const EXCLUDE_FILES = new Set(['nube.db', 'nube.db-wal', 'nube.db-shm', 'server.pid', 'agent.lock', 'sync.log']);

function usage() {
  process.stdout.write(`Nube Privada v${VERSION} - administracion

  node server/cli.js init [--data-dir <dir>]
  node server/cli.js create-user --username <usuario> [--admin] [--quota-gb <n>]   (contrasena por stdin)
  node server/cli.js reset-password --username <usuario>                          (contrasena por stdin)
  node server/cli.js info [--data-dir <dir>]
  node server/cli.js audit-verify
  node server/cli.js backup --out <archivo.npbackup>                               (frase de paso por stdin)
  node server/cli.js restore --in <archivo.npbackup> [--data-dir <dir>] [--force] [--check]
  node server/cli.js help
`);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function fail(msg) {
  process.stderr.write('ERROR: ' + msg + '\n');
  process.exit(1);
}

function readFirstLineFromStdin() {
  const data = readFileSync(0, 'utf8');
  const line = data.split(/\r?\n/)[0];
  if (!line) fail('No se recibio la contrasena por la entrada estandar.');
  return line;
}

async function readSecret(prompt) {
  if (!process.stdin.isTTY) return readFirstLineFromStdin();
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      if (!answer) reject(new Error('Entrada vacia'));
      else resolve(answer);
    });
  });
}

function parseDataDir() {
  const args = parseArgs(process.argv.slice(2));
  return args['data-dir'] || process.env.NP_DATA_DIR || undefined;
}

function openContext(dataDir) {
  const config = loadConfig({ dataDir });
  ensureDirs(config);
  const keys = crypto.initKeys(config.paths.masterKey);
  const db = openDb(config.paths.dbFile, { defaultQuotaBytes: config.defaultQuotaBytes });
  return { config, db, keys };
}

// ---------- init ----------
function cmdInit() {
  const { config, db, keys } = openContext(parseDataDir());
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  process.stdout.write(`Inicializado. Directorio: ${config.dataDir}\n`);
  process.stdout.write(`Llave maestra: ${keys.created ? 'creada ahora' : 'existente'}\n`);
  process.stdout.write(`Usuarios: ${users.n}. Base de datos: ${config.paths.dbFile}\n`);
  process.stdout.write('Siguiente paso: node server/cli.js create-user --username <usuario> --admin\n');
}

// ---------- create-user ----------
async function cmdCreateUser() {
  const args = parseArgs(process.argv.slice(2));
  const username = validateUsername(args.username || '');
  const password = validatePassword(await readSecret(`Contrasena para "${username}": `));
  const { config, db } = openContext(args['data-dir']);
  const quotaGb = args['quota-gb'] ? Number(args['quota-gb']) : 0;
  if (!Number.isFinite(quotaGb) || quotaGb < 0) fail('--quota-gb invalido');
  const now = Date.now();
  try {
    const info = db.prepare(`INSERT INTO users (username, display_name, email, pw_hash, is_admin, status,
      quota_bytes, used_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?, ?)`)
      .run(username, username, null, crypto.hashPassword(password), args.admin ? 1 : 0,
        Math.round(quotaGb * 1024 * 1024 * 1024), now, now);
    try {
      audit.log(db, {
        action: 'user.create',
        target: `user:${Number(info.lastInsertRowid)}`,
        username: 'cli',
        detail: { admin: Boolean(args.admin), quotaGb }
      });
    } catch (err) {
      process.stderr.write('Aviso: no se pudo registrar en auditoria: ' + err.message + '\n');
    }
    process.stdout.write(`Usuario "${username}" creado${args.admin ? ' como ADMINISTRADOR' : ''}.\n`);
    process.stdout.write(`Directorio de datos: ${config.dataDir}\n`);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) fail(`El usuario "${username}" ya existe.`);
    throw err;
  }
}

// ---------- reset-password ----------
async function cmdResetPassword() {
  const args = parseArgs(process.argv.slice(2));
  const username = validateUsername(args.username || '');
  const password = validatePassword(await readSecret(`Nueva contrasena para "${username}": `));
  const { db } = openContext(args['data-dir']);
  const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (!user) fail(`No existe el usuario "${username}".`);
  db.prepare('UPDATE users SET pw_hash = ?, failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(crypto.hashPassword(password), Date.now(), user.id);
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(Date.now(), user.id);
  process.stdout.write(`Contrasena actualizada para "${username}". Sesiones revocadas.\n`);
}

// ---------- info ----------
function cmdInfo() {
  const { config, db } = openContext(parseDataDir());
  const counts = {
    users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    admins: db.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND status = 'active'").get().n,
    files: db.prepare("SELECT COUNT(*) AS n FROM files WHERE state = 'active'").get().n,
    folders: db.prepare("SELECT COUNT(*) AS n FROM folders WHERE state = 'active'").get().n,
    trash: db.prepare("SELECT COUNT(*) AS n FROM files WHERE state = 'deleted'").get().n,
    shares: db.prepare('SELECT COUNT(*) AS n FROM shares WHERE revoked_at IS NULL').get().n,
    bytesUsed: db.prepare('SELECT COALESCE(SUM(used_bytes),0) AS n FROM users').get().n
  };
  let blobBytes = 0;
  try {
    for (const shard of readdirSync(config.paths.blobs)) {
      const shardPath = path.join(config.paths.blobs, shard);
      for (const uid of readdirSync(shardPath)) {
        for (const file of readdirSync(path.join(shardPath, uid))) {
          try { blobBytes += statSync(path.join(shardPath, uid, file)).size; } catch { /* ignorar */ }
        }
      }
    }
  } catch { /* sin blobs */ }
  const lines = [
    `Nube Privada v${VERSION}`,
    `Directorio de datos: ${config.dataDir}`,
    `URL publica:         ${config.publicBaseUrl}`,
    `TLS:                 ${config.tls.enabled ? 'activado' : 'DESACTIVADO'}`,
    `Usuarios:            ${counts.users} (admins activos: ${counts.admins})`,
    `Archivos/carpetas:   ${counts.files} / ${counts.folders} (en papelera: ${counts.trash})`,
    `Enlaces activos:     ${counts.shares}`,
    `Cuota usada:         ${(counts.bytesUsed / 1024 / 1024).toFixed(1)} MiB`,
    `Blobs en disco:      ${(blobBytes / 1024 / 1024).toFixed(1)} MiB`
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

// ---------- audit ----------
function cmdAuditVerify() {
  const { db } = openContext(parseDataDir());
  const result = audit.verify(db);
  if (result.ok) {
    process.stdout.write(`Cadena de auditoria integra (${result.checked} registros).\n`);
  } else {
    process.stderr.write(`CADENA DE AUDITORIA ROTA en el registro ${result.brokenAt} (revisados ${result.checked}).\n`);
    process.exit(2);
  }
}

// ---------- recorrido de archivos ----------
function walk(root, rel = '', out = []) {
  const dir = rel ? path.join(root, rel) : root;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      walk(root, childRel, out);
    } else if (entry.isFile()) {
      if (EXCLUDE_FILES.has(entry.name)) continue;
      if (entry.name.endsWith('.npbackup') || entry.name.endsWith('.tmp')) continue;
      out.push(childRel);
    }
  }
  return out;
}

function deriveBackupKey(passphrase, salt) {
  return scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
}

// ---------- backup ----------
async function cmdBackup() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) fail('Falta --out <archivo.npbackup>');
  const passphrase = await readSecret('Frase de paso del respaldo (minimo 12 caracteres): ');
  if (passphrase.length < 12) fail('La frase de paso debe tener al menos 12 caracteres.');
  const { config, db } = openContext(args['data-dir']);
  const outPath = path.resolve(String(args.out));
  mkdirSync(path.dirname(outPath), { recursive: true });
  const salt = randomBytes(16);
  const key = deriveBackupKey(passphrase, salt);
  const snapshot = path.join(config.paths.tmp, `snapshot-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);

  const entries = walk(config.dataDir).map((rel) => ({ rel, abs: path.join(config.dataDir, ...rel.split('/')) }));
  entries.push({ rel: 'nube.db', abs: snapshot });
  let totalBytes = 0;
  let done = 0;
  const fd = openSync(outPath, 'w');
  try {
    writeSync(fd, BACKUP_MAGIC);
    writeSync(fd, Buffer.from([salt.length]));
    writeSync(fd, salt);
    for (const entry of entries) {
      const st = statSync(entry.abs);
      totalBytes += st.size;
      const relBuf = Buffer.from(entry.rel, 'utf8');
      const pathHeader = Buffer.alloc(4 + relBuf.length);
      pathHeader.writeUInt32BE(relBuf.length, 0);
      relBuf.copy(pathHeader, 4);
      const iv = randomBytes(12);
      const sizeHeader = Buffer.alloc(12 + 8);
      iv.copy(sizeHeader, 0);
      sizeHeader.writeBigUInt64BE(BigInt(st.size), 12);
      writeSync(fd, pathHeader);
      writeSync(fd, sizeHeader);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(entry.rel, 'utf8'));
      const inFd = openSync(entry.abs, 'r');
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let offset = 0;
        while (offset < st.size) {
          const n = readSync(inFd, buf, 0, Math.min(buf.length, st.size - offset), offset);
          if (n <= 0) break;
          offset += n;
          const ct = cipher.update(buf.subarray(0, n));
          if (ct.length) writeSync(fd, ct);
        }
      } finally {
        closeSync(inFd);
      }
      const final = cipher.final();
      if (final.length) writeSync(fd, final);
      writeSync(fd, cipher.getAuthTag());
      done++;
      if (done % 50 === 0) process.stderr.write(`  ${done}/${entries.length} archivos...\n`);
    }
  } finally {
    closeSync(fd);
    try { unlinkSync(snapshot); } catch { /* ya borrado */ }
    for (const extra of [snapshot + '-wal', snapshot + '-shm']) {
      try { unlinkSync(extra); } catch { /* no existe */ }
    }
  }
  const outSize = statSync(outPath).size;
  process.stdout.write(`Respaldo cifrado creado: ${outPath}\n`);
  process.stdout.write(`Archivos: ${entries.length}, original: ${(totalBytes / 1024 / 1024).toFixed(1)} MiB, cifrado: ${(outSize / 1024 / 1024).toFixed(1)} MiB\n`);
  process.stdout.write('Guarde la frase de paso por separado: sin ella el respaldo es irrecuperable.\n');
}

// ---------- restore ----------
function safeRel(rel) {
  if (!rel || rel.includes('\0') || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  return true;
}

function readExact(fd, size) {
  const buf = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, buf, offset, size - offset, null);
    if (n <= 0) throw new Error('Archivo de respaldo truncado');
    offset += n;
  }
  return buf;
}

async function cmdRestore() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.in) fail('Falta --in <archivo.npbackup>');
  const checkOnly = Boolean(args.check);
  const passphrase = await readSecret('Frase de paso del respaldo: ');
  const inPath = path.resolve(String(args.in));
  if (!existsSync(inPath)) fail(`No existe ${inPath}`);
  const dataDir = path.resolve(args['data-dir'] || process.env.NP_DATA_DIR || path.join(process.env.LOCALAPPDATA || '.', 'NubePrivada'));
  if (!checkOnly && existsSync(dataDir)) {
    const existing = readdirSync(dataDir).filter((n) => n !== 'restore-tmp');
    if (existing.length && !args.force) {
      fail(`El directorio ${dataDir} no esta vacio. Use --force para sobrescribir o elija otro --data-dir.`);
    }
  }
  const fd = openSync(inPath, 'r');
  let entries = 0;
  let bytes = 0;
  try {
    const magic = readExact(fd, BACKUP_MAGIC.length);
    if (!magic.equals(BACKUP_MAGIC)) fail('El archivo no es un respaldo de Nube Privada.');
    const saltLen = readExact(fd, 1)[0];
    const salt = readExact(fd, saltLen);
    const key = deriveBackupKey(passphrase, salt);
    process.stderr.write('Descifrando...\n');
    for (;;) {
      let first;
      try {
        first = readExact(fd, 1);
      } catch {
        break; // fin de archivo limpio
      }
      const pathLenBuf = Buffer.concat([first, readExact(fd, 3)]);
      const pathLen = pathLenBuf.readUInt32BE(0);
      if (pathLen < 1 || pathLen > 4096) fail('Respaldo corrupto (ruta invalida).');
      const rel = readExact(fd, pathLen).toString('utf8');
      if (!safeRel(rel)) fail(`Ruta insegura en el respaldo: ${rel}`);
      const iv = readExact(fd, 12);
      const size = Number(readExact(fd, 8).readBigUInt64BE(0));
      if (!Number.isSafeInteger(size) || size < 0) fail('Respaldo corrupto (tamano invalido).');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(rel, 'utf8'));
      const target = path.join(dataDir, ...rel.split('/'));
      let outFd = -1;
      if (!checkOnly) {
        mkdirSync(path.dirname(target), { recursive: true });
        outFd = openSync(target, 'w', rel.startsWith('keys/') ? 0o600 : 0o644);
      }
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let remaining = size;
        while (remaining > 0) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
          if (n <= 0) throw new Error('Archivo de respaldo truncado');
          remaining -= n;
          const pt = decipher.update(buf.subarray(0, n));
          if (outFd >= 0 && pt.length) writeSync(outFd, pt);
        }
        const tag = readExact(fd, 16);
        decipher.setAuthTag(tag);
        const final = decipher.final();
        if (outFd >= 0 && final.length) writeSync(outFd, final);
      } catch (err) {
        if (outFd >= 0) { closeSync(outFd); outFd = -1; }
        if (/unable to authenticate|bad decrypt/i.test(err.message)) {
          fail('No se pudo descifrar: la frase de paso es incorrecta o el respaldo esta danado.');
        }
        throw err;
      } finally {
        if (outFd >= 0) closeSync(outFd);
      }
      entries++;
      bytes += size;
      if (entries % 100 === 0) process.stderr.write(`  ${entries} archivos...\n`);
    }
  } finally {
    closeSync(fd);
  }
  if (!entries) fail('El respaldo no contiene archivos.');
  if (checkOnly) {
    process.stdout.write(`Respaldo valido: ${entries} archivos, ${(bytes / 1024 / 1024).toFixed(1)} MiB descifrados correctamente.\n`);
  } else {
    process.stdout.write(`Restaurado en ${dataDir}: ${entries} archivos, ${(bytes / 1024 / 1024).toFixed(1)} MiB.\n`);
    process.stdout.write('Verifique la integridad con: node server/cli.js audit-verify\n');
    process.stdout.write('Y arranque el servidor con: node server/index.js\n');
  }
}

async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }
  switch (cmd) {
    case 'init':
      cmdInit();
      break;
    case 'create-user':
      await cmdCreateUser();
      break;
    case 'reset-password':
      await cmdResetPassword();
      break;
    case 'info':
      cmdInfo();
      break;
    case 'audit-verify':
      cmdAuditVerify();
      break;
    case 'backup':
      await cmdBackup();
      break;
    case 'restore':
      await cmdRestore();
      break;
    default:
      fail(`Comando desconocido: ${cmd}. Use "node server/cli.js help".`);
  }
}

main().catch((err) => fail(err.message));
