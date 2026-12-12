# CONTRATO TÉCNICO — Nube Privada (v1)

Fuente de verdad para todos los agentes. **No salirse de los nombres de archivo, exports ni formatos aquí definidos.**

## 0. Entorno

- Windows 11, Node **v24.21.0** incluido en:
  `C:\Program Files\nodejs\node.exe`
- **CERO dependencias npm.** Solo módulos nativos de Node (`node:sqlite`, `node:crypto`, `node:http`, `node:https`, `node:fs`, `node:path`, `node:stream`, `node:zlib`, etc.).
- ESM (`"type": "module"`). Todo `import` con extensión `.js`.
- Datos de ejecución en `dataDir` (por defecto `%LOCALAPPDATA%\NubePrivada`), **nunca** dentro del repo.
- Pruebas: `node --test "tests/*.test.js"` (unitarias + integración HTTP). Nota: en Node 24 el runner no acepta un directorio como argumento.
- El código y los documentos van en el repo; secretos, blobs y logs van en `dataDir`.

## 1. Estructura y propiedad de archivos

| Ruta | Dueño | Contenido |
|---|---|---|
| `server/util.js`, `server/config.js`, `server/crypto.js`, `server/db.js` | Lead | Núcleo |
| `server/app.js`, `server/index.js`, `server/cli.js` | Lead | Router, arranque, CLI |
| `server/storage.js`, `server/files.js`, `server/shares.js` | **datos** | Plano de datos |
| `server/auth.js`, `server/audit.js`, `server/admin.js`, `server/ratelimit.js` | **identidad** | Identidad y administración |
| `public/**` | **web** | Panel web |
| `sync/**`, `scripts/**`, `docs/DESPLIEGUE.md` | **sincronizacion** | Agente de sync y operaciones |
| `docs/CONTRATO.md`, `docs/API.md`, `README.md`, `tests/e2e.test.js`, `tests/crypto.test.js` | Lead | Contrato, pruebas núcleo |
| `tests/data.test.js` | datos | |
| `tests/auth.test.js` | identidad | |
| `tests/web.test.js` | web | |
| `tests/sync.test.js` | sincronizacion | |

**Regla:** cada agente escribe SOLO sus archivos. Nada de `npm install`. No arrancar el servidor en el puerto 8443 (reservado para la verificación final del Lead); usar puertos efímeros (0) en pruebas.

## 2. Base de datos (`server/db.js`, Lead)

`openDb(dataDir)` devuelve `DatabaseSync` con: `PRAGMA journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, esquema v1 creado si falta y `settings.schema_version='1'`.

Exports adicionales:
- `tx(db, fn)` — transacción síncrona `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`.
- `prepare(db, sql)` — statement cacheado.
- `nowMs()` — `Date.now()`.
- `getSetting(db, k)` / `setSetting(db, k, v)`.
- `recordChange(db, userId, kind, entityId, action, version|null)` — inserta en `changes`.
- `addUsedBytes(db, userId, delta)` — ajusta `users.used_bytes` sin bajar de 0.
- `defaultQuota(db)` — `settings.default_quota_bytes` (0 = ilimitado).

Esquema v1 exacto (columnas y tipos):

```sql
settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
users(id INTEGER PK AUTOINCREMENT, username TEXT UNIQUE COLLATE NOCASE NOT NULL,
  display_name TEXT, email TEXT COLLATE NOCASE, pw_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
  quota_bytes INTEGER NOT NULL DEFAULT 0, used_bytes INTEGER NOT NULL DEFAULT 0,
  totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, totp_last_step INTEGER,
  recovery_codes TEXT, failed_logins INTEGER NOT NULL DEFAULT 0, locked_until INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
sessions(id TEXT PK /* sha256 hex del token */, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'web', csrf TEXT NOT NULL, user_agent TEXT, ip TEXT,
  created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
folders(id INTEGER PK AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  parent_id INTEGER REFERENCES folders ON DELETE CASCADE, name_enc TEXT NOT NULL, name_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
files(id INTEGER PK AUTOINCREMENT, uid TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  folder_id INTEGER REFERENCES folders ON DELETE CASCADE, name_enc TEXT NOT NULL, name_hash TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0, mime TEXT, sha256 TEXT, version INTEGER NOT NULL DEFAULT 1,
  dek_wrapped TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, deleted_at INTEGER);
file_versions(id INTEGER PK AUTOINCREMENT, file_id INTEGER NOT NULL REFERENCES files ON DELETE CASCADE,
  version INTEGER NOT NULL, size INTEGER NOT NULL, sha256 TEXT, mime TEXT, dek_wrapped TEXT NOT NULL,
  created_at INTEGER NOT NULL, created_by INTEGER, UNIQUE(file_id, version));
uploads(id TEXT PK, user_id INTEGER NOT NULL, name_enc TEXT NOT NULL, name_hash TEXT NOT NULL,
  folder_id INTEGER, file_id INTEGER, base_version INTEGER, size INTEGER NOT NULL, mime TEXT, sha256 TEXT,
  chunk_size INTEGER NOT NULL, total_chunks INTEGER NOT NULL, received TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
shares(id INTEGER PK AUTOINCREMENT, token_hash TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, file_id INTEGER REFERENCES files ON DELETE CASCADE,
  password_hash TEXT, expires_at INTEGER, max_downloads INTEGER, download_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, revoked_at INTEGER, CHECK ((file_id IS NOT NULL)+(folder_id IS NOT NULL)=1));
changes(seq INTEGER PK AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, entity_id INTEGER NOT NULL,
  action TEXT NOT NULL, version INTEGER, ts INTEGER NOT NULL);
audit(id INTEGER PK AUTOINCREMENT, ts INTEGER NOT NULL, user_id INTEGER, username TEXT, ip TEXT,
  action TEXT NOT NULL, target TEXT, detail TEXT, prev_hmac TEXT NOT NULL, hmac TEXT NOT NULL);
ratelimit(key TEXT PK, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
-- índices: ux_folders_name UNIQUE(user_id, IFNULL(parent_id,0), name_hash) WHERE state='active';
--          ux_files_name  UNIQUE(user_id, IFNULL(folder_id,0), name_hash) WHERE state='active';
--          idx_changes_user(user_id, seq); idx_sessions_user(user_id); idx_files_folder(user_id, folder_id);
--          idx_folders_parent(user_id, parent_id);
```

Partición de blobs por versión: `file_versions` guarda un `dek_wrapped` por versión; `files.dek_wrapped` es la copia de la versión activa.

## 3. Criptografía (`server/crypto.js`, Lead)

Llave maestra: 32 bytes en `<dataDir>/keys/master.key` (modo 0600). Derivaciones HKDF-SHA256:
`kek` (salt `np-kek-v1`, info `dek-wrap`), `meta` (`np-meta-v1`/`names`), `audit` (`np-audit-v1`/`audit-chain`), `token` (`np-token-v1`/`tokens`).

- **Contraseñas:** scrypt `N=32768, r=8, p=1`, salt 16B, keylen 32. Formato almacenado: `scrypt$32768$8$1$<saltB64>$<hashB64>`. Comparación `timingSafeEqual`.
- **Sesiones/tokens:** 32 bytes `base64url`; en DB solo `sha256Hex(token)`.
- **Nombres de archivo/carpeta:** AES-256-GCM con `meta`, IV 12B aleatorio, AAD `np-meta-v1` (AAD por defecto de `encryptMeta`); salida `base64(iv|tag|ct)`. Hash determinista para unicidad: `HMAC-SHA256(meta, 'name:'+nombreNormalizado)` en hex.
- **DEK por versión:** 32 bytes aleatorios. Envoltura: AES-256-GCM con `kek`, AAD `np-dek-v1`, `base64(iv|tag|ct)`.
- **Contenido de archivo:** GCM por trozos de tamaño fijo `chunkSize` (1 MiB; el último puede ser menor; archivo vacío = 1 trozo de 0 bytes).
  Formato de blob: registros concatenados `u32be ctLen | u32be ptLen | nonce(12) | ciphertext | tag(16)`.
  `ctLen == ptLen`; registro lleno = `36 + chunkSize` bytes ⇒ acceso aleatorio por índice.
  AAD por trozo: `` `np-file-v1|${uid}|${version}|${index}|${totalChunks}` `` (impiden reordenar/truncar).
- **TOTP:** RFC 6238, SHA-1, 6 dígitos, 30 s, ventana ±1, secreto 20B base32, cifrado con `meta` (AAD `np-totp-v1`). Anti-replay con `users.totp_last_step`.
- **Códigos de recuperación:** 10 códigos de 10 caracteres; en DB solo `HMAC-SHA256(meta, 'recovery:'+código)` en hex.
- **Auditoría (cadena de hash):** `hmac = HMAC(audit, prevHmac + '|' + id + '|' + ts + '|' + userId + '|' + action + '|' + target + '|' + detail + '|' + ip)` hex; génesis `prev_hmac='GENESIS'`.
- **Tokens firmados** (acceso a enlaces públicos): `signToken(payload, purpose, ttlSec)` → `base64url(json).hexHmac`; `verifyToken`.

Exports exactos: `initKeys(masterKeyPath)`, `keyCheck()`, `encryptMeta(str, aad?)`, `decryptMeta(b64, aad?)`, `hashName(name)`, `hashPassword(pw)`, `verifyPassword(pw, stored)`, `generateDek()`, `wrapDek(dek)`, `unwrapDek(b64)`, `sha256Hex(data)`, `randomToken(n=32)`, `hmacHex(keyPurpose, data)`, `recoveryHash(code)`, `signToken(payload, purpose, ttlSec)`, `verifyToken(token, purpose)`, `generateTotpSecret()`, `totpCode(secret, ts=Date.now())`, `verifyTotp(secret, code, window=1)`, `otpauthUrl(secret, account)`, `createEncryptTransform({dek,uid,version,totalChunks,chunkSize})` (property `sha256Hex` al terminar), `createDecryptTransform({dek,uid,version,totalChunks,chunkSize})`, `decryptRangeToBuffer(blobPath, {dek,uid,version,totalChunks,chunkSize,start,end})`.

## 4. Configuración (`server/config.js`, Lead)

`loadConfig({dataDir?, path?, overrides?})` → objeto con: `instanceName, host, port, publicBaseUrl, dataDir, tls{enabled,pfxPath,pfxPassphrasePath,certPath,keyPath}, chunkSize=1048576, maxUploadBytes=0, defaultQuotaBytes=0, sessionTtlMs, apiTokenTtlMs, registrationEnabled=false, versionRetention=20, trashRetentionDays=30, trustProxy=false, logLevel`.
`config.paths` = `{data, keys, blobs, uploads, tmp, logs, certs, dbFile, masterKey, configFile, pfxFile, pfxPassFile}`.
`ensureDirs(config)` crea todos los directorios (modo restrictivo en Windows vía `icacls` en scripts).
Archivo: `<dataDir>/config.json`. Variables de entorno: `NP_DATA_DIR`, `NP_PORT`, `NP_HOST`, `NP_PUBLIC_URL`, `NP_TLS=0`.

## 5. Utilidades (`server/util.js`, Lead)

`ApiError(code, message, status, extra)` con `.code/.status/.extra`; `readJson(req, limit)`, `readRaw(req, limit)`, `parseCookies(header)`, `setCookie(res,name,value,opts)`, `clearCookie(res,name)`, `securityHeaders()`, `validateName(name)` (1–255, sin `/ \ : * ? " < > |`, sin control, no `.`/`..`, sin terminar en espacio o punto), `safeEqual(a,b)`, `base64url(buf)`, `fromBase64url(s)`, `contentDisposition(name)`, `ipOf(req,config)`, `createLogger(config)` → `{debug,info,warn,error,child(name)}`.

## 6. Interfaz HTTP (`server/app.js`, Lead)

Rutas son funciones exportadas por módulo. Firma: `async function handler(ctx) → Resultado`.
`ctx = {req, res, method, path, params, query, cookies, ip, user, session, config, db, services, log, body}`.
`Resultado`: `{json, status?, headers?}` | `{stream, status?, headers?}` | `{text, status?, headers?}` | `{redirect}` | `{noContent}`. `throw new ApiError(...)` para errores.
`services = {auth, files, shares, admin, storage, crypto, db, util, config, audit, ratelimit}`.

Errores: `{"error":{"code":"CODIGO","message":"texto"}}`; códigos: `BAD_REQUEST, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, CONFLICT, QUOTA_EXCEEDED, RATE_LIMITED, LOCKED, PAYLOAD_TOO_LARGE, INTERNAL`.
Autenticación: cookie `np_session` (web) o `Authorization: Bearer <token>` (sync, sin CSRF). CSRF obligatorio en métodos mutantes vía cookie: cabecera `X-CSRF-Token` == `session.csrf`.

### Endpoints (contrato exacto)

Autenticación (`server/auth.js`, identidad):
- `POST /api/auth/login` `{username,password,totpCode?}` → `{user, csrf}` + cookie. Errores `UNAUTHORIZED`, `LOCKED`, `2FA_REQUIRED` (`{error:{code:'2FA_REQUIRED'}}`).
- `POST /api/auth/token` `{username,password,totpCode?}` → `{token, expiresAt, user}` (Bearer, `kind='api'`, TTL `apiTokenTtlMs`).
- `POST /api/auth/logout` → 204.
- `GET /api/auth/me` → `{user, csrf}`; `user={id,username,displayName,email,isAdmin,status,quotaBytes,usedBytes,totpEnabled,createdAt}`.
- `POST /api/auth/password` `{currentPassword,newPassword}` → 204 (revoca otras sesiones).
- `GET /api/auth/sessions` → `{sessions:[{id,kind,ip,userAgent,createdAt,lastSeen,current}]}`; `DELETE /api/auth/sessions/:id` → 204.
- `POST /api/auth/2fa/setup` → `{secret, otpauthUrl, recoveryCodes:[...]}`; `POST /api/auth/2fa/enable` `{code}` → 204; `POST /api/auth/2fa/disable` `{password}` → 204.
Registro público solo si `registrationEnabled`: `POST /api/auth/register`.

Archivos (`server/files.js`, datos):
- `GET /api/files?folderId=` → `{folder:{id,name}|null, breadcrumb:[{id,name}], items:[...], quota:{used,quota}}`; item archivo `{kind:'file', id, name, size, mime, sha256, version, folderId, createdAt, updatedAt}`; carpeta `{kind:'folder', id, name, parentId, createdAt, updatedAt}`.
- `POST /api/files/folders` `{name,parentId?}` → `{folder}` 201.
- `PATCH /api/files/folders/:id` `{name?,parentId?}` → `{folder}`.
- `DELETE /api/files/folders/:id` → 204 (a papelera en cascada).
- `POST /api/files/upload/init` `{name,folderId?,size,mime?,sha256?,fileId?,baseVersion?}` → 201 `{uploadId, chunkSize, totalChunks, nextChunk}`. Valida nombre, cuota y conflicto de nombre (`CONFLICT`).
- `PUT /api/files/upload/:uploadId/chunks/:index` cuerpo `application/octet-stream` (≤ chunkSize) → `{received:[...], complete:bool}`.
- `POST /api/files/upload/:uploadId/complete` → 201 `{file}`. Verifica tamaño y sha256; si `baseVersion` no coincide con la versión del servidor → 409 `CONFLICT` `{serverFile}`; guarda nueva versión y crea `changes`.
- `DELETE /api/files/upload/:uploadId` → 204.
- `GET /api/files/:id` → `{file}`.
- `GET /api/files/:id/download` → stream (`Content-Disposition: attachment`, soporta `Range`).
- `GET /api/files/:id/preview` → stream inline (solo tipos seguros; `X-Content-Type-Options: nosniff`, CSP `default-src 'none'`).
- `GET /api/files/:id/preview.pdf` → vista previa de documentos Office/OpenDocument convertida a PDF en el servidor (Word/Excel/PowerPoint de Office o LibreOffice). Requiere propietario autenticado; responde 415 con una página HTML explicativa si el tipo no aplica o no hay convertidor.
- `PATCH /api/files/:id` `{name?,folderId?}` → `{file}`.
- `POST /api/files/bulk-rename` `{items:[{id,name}]}` → `{files}`. Renombra hasta 200 archivos en una transacción; valida nombres y detecta conflictos (409).
- `DELETE /api/files/:id` → 204.
- `GET /api/files/:id/versions` → `{versions:[{version,size,sha256,createdAt,current}]}`.
- `POST /api/files/:id/versions/:version/restore` → `{file}`.
- `GET /api/sync/changes?since=0&limit=500` → `{cursor, hasMore, changes:[{seq,kind,action,id,name,parentId,size,mime,sha256,version,updatedAt}]}`. `action` ∈ `upsert|delete`; las entidades borradas también traen nombre.
- `GET /api/search?q=` → `{items:[...máx 200]}`.
- `GET /api/trash` → `{items:[{kind,id,name,size,deletedAt}]}`; `POST /api/trash/:kind/:id/restore` → 204; `DELETE /api/trash/:kind/:id` → 204 (purga); `POST /api/trash/empty` → 204.

Compartidos (`server/shares.js`, datos):
- `POST /api/shares` `{fileId, password?, expiresInHours?, maxDownloads?}` → 201 `{share:{id,url,token,expiresAt,maxDownloads}}`
- `GET /api/shares` → `{shares:[...]}`; `DELETE /api/shares/:id` → 204.
- Público (sin sesión): `GET /api/public/shares/:token` → `{name,size,mime,kind:'file',requiresPassword,expiresAt,allowDownload}`; `POST /api/public/shares/:token/unlock` `{password}` → 204 + cookie firmada `np_share`; `GET /api/public/shares/:token/download` → stream (respeta expiración, contraseña, contador).
- Página `/s/:token` → sirve `public/share.html`.

Administración (`server/admin.js`, identidad; requiere `is_admin`):
- `GET /api/admin/users` → `{users:[...]}`; `POST /api/admin/users` `{username,password,displayName?,email?,isAdmin?,quotaBytes?}` → 201 `{user}`; `PATCH /api/admin/users/:id` `{displayName?,email?,quotaBytes?,status?,isAdmin?,password?}` → `{user}`; `DELETE /api/admin/users/:id` → 204 (deshabilitar).
- `GET /api/admin/stats` → `{users, files, folders, bytesUsed, shares, diskFree, diskTotal, uptimeSec}`.
- `GET /api/admin/audit?limit=200&offset=0` → `{entries:[...]}`; `GET /api/admin/audit/verify` → `{ok, checked, brokenAt}`.

Salud: `GET /api/health` → `{ok:true, version, time}`.
Estáticos: `/` → `public/index.html`; `/login` → `public/login.html`; `/s/:token` → `public/share.html`; resto de `public/`.

## 7. Reglas de seguridad obligatorias

1. Nunca interpolar rutas de disco con nombres de usuario: blobs solo bajo `uid` aleatorio.
2. `validateName` en todo nombre; rechazo de rutas y caracteres de control.
3. Toda consulta SQL con parámetros `?`.
4. Comparaciones de secretos con `timingSafeEqual`.
5. No registrar contraseñas, tokens, claves ni nombres de archivo en logs ni auditoría.
6. Límites: JSON 1 MiB, chunk `chunkSize`, cuerpo total de subida acotado.
7. Las respuestas de descarga llevan `X-Content-Type-Options: nosniff`; los previews, CSP restrictiva.
8. El agente de sync guarda credenciales solo como token revocable y usa HTTPS con verificación de certificado (pinned al `dataDir` de certificados, configurable).
9. Papelera: retención `trashRetentionDays`; versiones: `versionRetention` por archivo.

## 8. Exports internos exactos

**`server/storage.js` (datos)**
`initStorage(config)`, `blobPath(config, uid, version)`, `ensureUploadDir(config, uploadId)`,
`chunkPath(config, uploadId, index)`, `writeUploadChunk(config, uploadId, index, buffer)`,
`receivedChunks(config, uploadId)`, `removeUpload(config, uploadId)`,
`encryptUpload({config, uploadId, chunkPaths, dek, uid, version, totalChunks, destPath})` → `Promise<{bytes, sha256}>`,
`removeBlob(config, uid, version)`, `blobSize(blobPath)`.

**`server/files.js` (datos)** — handlers: `listFiles, createFolder, updateFolder, deleteFolder,
initUpload, putChunk, completeUpload, cancelUpload, getFile, downloadFile, previewFile, updateFile,
deleteFile, listVersions, restoreVersion, listTrash, restoreTrash, purgeTrash, emptyTrash, searchFiles, syncChanges`.
Todas devuelven `Resultado` (nunca escriben `res` directamente). Llaman a `ctx.services.audit?.log(...)` si existe.

**`server/shares.js` (datos)** — `createShare, listShares, revokeShare, publicInfo, publicUnlock, publicDownload`.

**`server/auth.js` (identidad)** — `authenticate(ctx)` → `{user, session}` | `null` (lee cookie `np_session`
o `Authorization: Bearer`; valida caducidad/revocación/estado; actualiza `last_seen` como máximo 1 vez/minuto);
handlers `login, loginToken, logout, me, changePassword, listSessions, revokeSession, setup2fa, enable2fa, disable2fa`.

**`server/audit.js` (identidad)** — `log(db, {userId, username, ip, action, target, detail})` (cadena HMAC,
solo `db`), `list(db, {limit, offset})`, `verify(db)` → `{ok, checked, brokenAt}`.

**`server/admin.js` (identidad)** — `listUsers, createUser, updateUser, deleteUser, stats, listAudit, verifyAudit`.

**`server/ratelimit.js` (identidad)** — `hit(key, limit, windowMs)` → `{allowed, retryAfterSec}`;
`reset(key)`; `sweep()`. Estado en memoria, una sola instancia.

**`server/app.js` (Lead)** expone `createApp({config, db, services, logger})` → función
`(req, res)` manejadora de Node; resuelve autenticación con `services.auth.authenticate(ctx)`,
aplica CSRF (`X-CSRF-Token`), limita tamaño, sirve `public/`, y normaliza `Resultado`.
**`server/index.js` (Lead)** arranca HTTPS (PFX o PEM) o HTTP si `tls.enabled=false`, y llama
`services.storage.initStorage(config)` una vez.

Convención de pruebas: cada handler recibe `ctx` con `{req, res, method, path, params, query,
cookies, ip, user, session, config, db, services, log, body}`; `services` incluye al menos
`{auth, files, shares, admin, storage, crypto, db, util, config, audit, ratelimit}`.
