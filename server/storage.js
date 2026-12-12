// Almacenamiento en disco: blobs cifrados por version y trozos de subida.
// Nada de este modulo conoce la base de datos: solo rutas y ficheros.
import { randomBytes } from 'node:crypto';
import {
  createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync,
  unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as crypto from './crypto.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function safeSegment(value, label) {
  const text = String(value);
  if (!SAFE_ID.test(text)) throw new Error(`${label} invalido`);
  return text;
}

function safeIndex(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0x7fffffff) throw new Error('Indice de trozo invalido');
  return n;
}

function tmpSuffix() {
  return randomBytes(6).toString('hex');
}

// Crea (si faltan) los directorios raiz de blobs y subidas.
export async function initStorage(config) {
  mkdirSync(config.paths.blobs, { recursive: true });
  mkdirSync(config.paths.uploads, { recursive: true });
  return { ok: true };
}

// Ruta de un blob de version: <blobs>/<uid.slice(0,2)>/<uid>/<version>.blob
export function blobPath(config, uid, version) {
  const id = safeSegment(uid, 'uid');
  const v = Number(version);
  if (!Number.isInteger(v) || v < 1) throw new Error('Version invalida');
  return path.join(config.paths.blobs, id.slice(0, 2), id, `${v}.blob`);
}

export function ensureUploadDir(config, uploadId) {
  const dir = path.join(config.paths.uploads, safeSegment(uploadId, 'uploadId'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function chunkPath(config, uploadId, index) {
  const dir = path.join(config.paths.uploads, safeSegment(uploadId, 'uploadId'));
  return path.join(dir, `${safeIndex(index)}.bin`);
}

// Escritura atomica de un trozo: fichero temporal + rename en el mismo directorio.
export function writeUploadChunk(config, uploadId, index, buffer) {
  const dir = ensureUploadDir(config, uploadId);
  const final = chunkPath(config, uploadId, index);
  const tmp = path.join(dir, `${safeIndex(index)}.bin.${tmpSuffix()}.tmp`);
  try {
    writeFileSync(tmp, buffer);
    renameSync(tmp, final);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* nada que limpiar */ }
    throw err;
  }
  return final;
}

// Indices de trozos presentes en disco, ordenados ascendentemente.
export function receivedChunks(config, uploadId) {
  const dir = path.join(config.paths.uploads, safeSegment(uploadId, 'uploadId'));
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const entry of entries) {
    const m = /^(\d+)\.bin$/.exec(entry);
    if (m) out.push(Number(m[1]));
  }
  out.sort((a, b) => a - b);
  return out;
}

export function removeUpload(config, uploadId) {
  const dir = path.join(config.paths.uploads, safeSegment(uploadId, 'uploadId'));
  rmSync(dir, { recursive: true, force: true });
}

export function removeBlob(config, uid, version) {
  rmSync(blobPath(config, uid, version), { force: true });
}

export function blobSize(blobPathValue) {
  try {
    return statSync(blobPathValue).size;
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
}

// Encadena los trozos en orden a traves de createEncryptTransform y escribe el blob.
// Devuelve { bytes, sha256 } donde bytes y sha256 corresponden al texto claro.
export async function encryptUpload({ config, uploadId, chunkPaths, dek, uid, version, totalChunks, destPath }) {
  if (!Array.isArray(chunkPaths)) throw new Error('chunkPaths invalido');
  const total = Number(totalChunks);
  if (!Number.isInteger(total) || total < 1) throw new Error('totalChunks invalido');
  if (chunkPaths.length !== total) throw new Error('Numero de trozos inconsistente');
  const chunkSize = Math.max(1, Math.floor(Number(config.chunkSize) || 1048576));

  const transform = crypto.createEncryptTransform({ dek, uid, version, totalChunks: total, chunkSize });
  const destDir = path.dirname(destPath);
  mkdirSync(destDir, { recursive: true });
  const tmpDest = path.join(destDir, `${path.basename(destPath)}.${tmpSuffix()}.tmp`);
  let bytes = 0;

  async function* readSequential(paths) {
    for (const filePath of paths) {
      const stream = createReadStream(filePath);
      for await (const chunk of stream) {
        bytes += chunk.length;
        yield chunk;
      }
    }
  }

  try {
    await pipeline(Readable.from(readSequential(chunkPaths)), transform, createWriteStream(tmpDest));
    const sha256 = transform.sha256Hex;
    if (typeof sha256 !== 'string') throw new Error('sha256 no disponible');
    renameSync(tmpDest, destPath);
    return { bytes, sha256 };
  } catch (err) {
    try { unlinkSync(tmpDest); } catch { /* nada que limpiar */ }
    throw err;
  }
}
