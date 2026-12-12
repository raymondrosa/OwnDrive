// Carga y validacion de configuracion. Todo lo persistente vive en dataDir.
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const VERSION = '1.0.0';

export const DEFAULTS = Object.freeze({
  instanceName: 'OwnDrive',
  host: '0.0.0.0',
  port: 8443,
  publicBaseUrl: '',
  chunkSize: 1024 * 1024,
  maxUploadBytes: 0,
  defaultQuotaBytes: 0,
  sessionTtlMs: 12 * 60 * 60 * 1000,
  apiTokenTtlMs: 90 * 24 * 60 * 60 * 1000,
  registrationEnabled: false,
  versionRetention: 20,
  trashRetentionDays: 30,
  trustProxy: false,
  logLevel: 'info',
  logToConsole: true,
  tls: {
    enabled: true,
    pfxPath: null,
    pfxPassphrasePath: null,
    certPath: null,
    keyPath: null
  }
});

export function defaultDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'NubePrivada');
}

export function pathsFor(dataDir) {
  const data = path.resolve(dataDir);
  const keys = path.join(data, 'keys');
  const certs = path.join(data, 'certs');
  return {
    data,
    keys,
    blobs: path.join(data, 'blobs'),
    uploads: path.join(data, 'uploads'),
    tmp: path.join(data, 'tmp'),
    logs: path.join(data, 'logs'),
    certs,
    dbFile: path.join(data, 'nube.db'),
    masterKey: path.join(keys, 'master.key'),
    configFile: path.join(data, 'config.json'),
    pfxFile: path.join(certs, 'server.pfx'),
    pfxPassFile: path.join(certs, 'server.pfx.pass'),
    certPem: path.join(certs, 'server.crt'),
    keyPem: path.join(certs, 'server.key'),
    syncDir: path.join(data, 'sync')
  };
}

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.NP_DATA_DIR || defaultDataDir());
  const configFile = opts.configFile || path.join(dataDir, 'config.json');
  let fileCfg = {};
  if (existsSync(configFile)) {
    try {
      fileCfg = JSON.parse(readFileSync(configFile, 'utf8'));
    } catch (err) {
      throw new Error(`No se pudo leer ${configFile}: ${err.message}`);
    }
  }
  let config = deepMerge(DEFAULTS, fileCfg);

  const env = process.env;
  if (env.NP_PORT) config.port = Number(env.NP_PORT);
  if (env.NP_HOST) config.host = env.NP_HOST;
  if (env.NP_PUBLIC_URL) config.publicBaseUrl = env.NP_PUBLIC_URL;
  if (env.NP_INSTANCE_NAME) config.instanceName = env.NP_INSTANCE_NAME;
  if (env.NP_TLS !== undefined && /^(0|false|no)$/i.test(env.NP_TLS)) config.tls = { ...config.tls, enabled: false };

  config = deepMerge(config, opts.overrides || {});
  config.dataDir = dataDir;
  config.configFile = configFile;
  config.paths = pathsFor(dataDir);

  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('Puerto invalido en la configuracion');
  }
  if (!config.tls.pfxPath) config.tls.pfxPath = config.paths.pfxFile;
  if (!config.tls.pfxPassphrasePath) config.tls.pfxPassphrasePath = config.paths.pfxPassFile;
  if (!config.tls.certPath) config.tls.certPath = config.paths.certPem;
  if (!config.tls.keyPath) config.tls.keyPath = config.paths.keyPem;
  if (!config.publicBaseUrl) {
    const scheme = config.tls.enabled === false ? 'http' : 'https';
    const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
    config.publicBaseUrl = `${scheme}://${host}:${config.port}`;
  }
  return config;
}

export function ensureDirs(config) {
  const dirs = [config.paths.data, config.paths.keys, config.paths.blobs, config.paths.uploads,
    config.paths.tmp, config.paths.logs, config.paths.certs, config.paths.syncDir];
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  return config.paths;
}

export function saveConfig(config) {
  const out = {
    instanceName: config.instanceName,
    host: config.host,
    port: config.port,
    publicBaseUrl: config.publicBaseUrl,
    chunkSize: config.chunkSize,
    maxUploadBytes: config.maxUploadBytes,
    defaultQuotaBytes: config.defaultQuotaBytes,
    sessionTtlMs: config.sessionTtlMs,
    apiTokenTtlMs: config.apiTokenTtlMs,
    registrationEnabled: config.registrationEnabled,
    versionRetention: config.versionRetention,
    trashRetentionDays: config.trashRetentionDays,
    trustProxy: config.trustProxy,
    logLevel: config.logLevel,
    tls: {
      enabled: config.tls.enabled,
      pfxPath: config.tls.pfxPath,
      pfxPassphrasePath: config.tls.pfxPassphrasePath,
      certPath: config.tls.certPath,
      keyPath: config.tls.keyPath
    }
  };
  mkdirSync(config.dataDir, { recursive: true });
  const tmp = config.configFile + '.tmp';
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', 'utf8');
  renameSync(tmp, config.configFile);
  return out;
}
