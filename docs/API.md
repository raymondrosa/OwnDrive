# API de Nube Privada v1

Referencia completa de la interfaz HTTP de Nube Privada 1.0.0. Todos los endpoints
descritos aquí están implementados en `server/` y son la única interfaz que deben usar el
panel web, el agente de sincronización y cualquier cliente externo. La fuente de verdad
de diseño es `docs/CONTRATO.md`; este documento describe el contrato observable.

- **Base URL por defecto:** `https://localhost:8443`
- **Formato:** JSON UTF-8 (`Content-Type: application/json; charset=utf-8`) salvo subida
  de trozos (`application/octet-stream`) y descargas (flujo binario).
- **Versión:** 1.0.0 (`GET /api/health` la expone). No hay prefijo `/v1`; la compatibilidad
  se gestiona por versión de la aplicación.

---

## 1. Convenciones

### 1.1 Autenticación

Hay dos mecanismos mutuamente excluyentes por petición:

| Mecanismo | Cómo se envía | Uso previsto | CSRF |
|---|---|---|---|
| Cookie de sesión web | cookie `np_session` | Panel web | Obligatorio en métodos mutantes |
| Token Bearer | `Authorization: Bearer <token>` | Agente de sync y scripts | No aplica |

- La cookie se emite en `POST /api/auth/login` y en `POST /api/auth/register`.
  Atributos: `HttpOnly`, `Secure` (si TLS está activo), `SameSite=Strict`, `Path=/`,
  `Max-Age` = `sessionTtlMs` (12 h por defecto).
- El token Bearer se emite en `POST /api/auth/token` y es una **sesión de tipo `api`**
  revocable (`GET /api/auth/sessions`), con TTL `apiTokenTtlMs` (90 días por defecto).
- Si una petición trae cookie y `Authorization`, se usa la cookie.
- Los endpoints públicos de enlaces (`/api/public/*`) no requieren autenticación.

### 1.2 CSRF

En toda petición mutante (`POST`, `PUT`, `PATCH`, `DELETE`) autenticada **por cookie** se
debe enviar:

```
X-CSRF-Token: <csrf>
```

El valor `csrf` se obtiene en el login (`{user, csrf}`) o en `GET /api/auth/me`. Si falta
o no coincide, la respuesta es:

```json
{ "error": { "code": "FORBIDDEN", "message": "Token CSRF invalido o ausente" } }
```

con estado `403`. Los endpoints públicos (`/api/public/*`) no exigen CSRF.

### 1.3 Formato de errores

```json
{
  "error": {
    "code": "CODIGO",
    "message": "texto legible"
  }
}
```

Algunos errores añaden campos extra junto a `code`/`message`:

| Extra | Dónde aparece |
|---|---|
| `retryAfterSec` | `429 RATE_LIMITED`, `423 LOCKED` |
| `serverFile` | `409 CONFLICT` en subidas (estado actual del archivo en el servidor) |
| `received` | `400 BAD_REQUEST` al completar una subida con trozos faltantes |

Códigos:

| Código | HTTP | Significado |
|---|---|---|
| `BAD_REQUEST` | 400 (415 en preview no permitido) | Parámetros inválidos, JSON mal formado, trozo incorrecto |
| `UNAUTHORIZED` | 401 | Sin sesión, credenciales incorrectas, contraseña de enlace incorrecta |
| `2FA_REQUIRED` | 401 | Falta el código 2FA en login/token (código de error adicional al contrato) |
| `FORBIDDEN` | 403 | CSRF inválido, permisos insuficientes, descargas agotadas |
| `NOT_FOUND` | 404 | Recurso inexistente o no accesible para el usuario |
| `CONFLICT` | 409 | Nombre duplicado, versión desactualizada, cuota excedida |
| `QUOTA_EXCEEDED` | 409 | El archivo no cabe en la cuota del usuario |
| `PAYLOAD_TOO_LARGE` | 413 | Cuerpo o archivo por encima del límite |
| `LOCKED` | 423 | Cuenta bloqueada temporalmente (`retryAfterSec`) |
| `RATE_LIMITED` | 429 | Demasiados intentos (`retryAfterSec`) |
| `INTERNAL` | 500 | Error no controlado; el mensaje nunca incluye detalles internos |

### 1.4 Cabeceras de respuesta

Todas las respuestas incluyen:

```
Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; ...
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
X-XSS-Protection: 0
```

Además:

- Respuestas JSON: `Cache-Control: no-store`.
- Páginas HTML: `Cache-Control: no-store` y CSP estricta.
- Descargas: `Content-Type` según el archivo, `Content-Disposition: attachment;
  filename=...; filename*=UTF-8''...`, `Accept-Ranges: bytes`,
  `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- Previsualizaciones: `Content-Disposition: inline`, `Cache-Control: no-store` y
  `Content-Security-Policy: default-src 'none'; sandbox`.
- Respuestas `206 Partial Content` con `Content-Range` cuando se solicita `Range`.

No se envían cabeceras CORS: el API no está pensado para consumo entre orígenes.

### 1.5 Límites y valores por defecto

| Límite | Valor |
|---|---|
| Cuerpo JSON | 1 MiB |
| Trozo de subida | `chunkSize` (1 MiB por defecto) |
| Archivo máximo | `maxUploadBytes` (0 = sin límite global) |
| Cuota por usuario | `quotaBytes` (0 = ilimitada) |
| Subidas abiertas | caducan a las 24 h |
| `GET /api/sync/changes` | `limit` 1–1000 (por defecto 500) |
| `GET /api/search` | máximo 200 resultados |
| `GET /api/admin/audit` | `limit` 1–1000 (por defecto 200) |
| Enlaces: `expiresInHours` | 1–8760 (1 año) |
| Enlaces: `maxDownloads` | 1–100000 |
| Enlaces: contraseña | 8–1024 caracteres |
| Intentos de desbloqueo de enlace | 10 por enlace+IP cada 15 min |
| Cookie de enlace desbloqueado | `np_share`, 1 h |
| Sesión web | 12 h |
| Token API | 90 días |

Todos los IDs (`:id`, `:uploadId`, `:token`) son opacos para el cliente: numéricos para
archivos, carpetas, usuarios y enlaces; hexadecimales/aleatorios para subidas.

### 1.6 Paginación y orden

- `GET /api/files`: carpetas primero y luego archivos, ambos por nombre (orden
  lexicográfico sin distinguir mayúsculas). No pagina.
- `GET /api/sync/changes`: orden ascendente por `seq`, paginado por cursor.
- `GET /api/admin/audit`: orden descendente por `id`, paginado por `limit`/`offset`.
- `GET /api/shares` y `GET /api/trash`: sin paginación, orden descendente por creación.

---

## 2. Salud

### `GET /api/health`

Público. Sin autenticación ni CSRF.

**Respuesta 200**

```json
{ "ok": true, "version": "1.0.0", "time": "2026-01-31T14:05:00.000Z" }
```

---

## 3. Autenticación

### `POST /api/auth/login`

Público. Crea una sesión web y devuelve el token CSRF.

**Cuerpo**

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `username` | string | sí | Nombre de usuario (3–32, minúsculas) |
| `password` | string | sí | Contraseña |
| `totpCode` | string | si 2FA activo | Código TOTP de 6 dígitos o código de recuperación |

**Petición**

```http
POST /api/auth/login HTTP/1.1
Content-Type: application/json

{ "username": "ana", "password": "MiClaveSegura#2026" }
```

**Respuesta 200**

```json
{
  "user": {
    "id": 2,
    "username": "ana",
    "displayName": "Ana Pérez",
    "email": "ana@example.com",
    "isAdmin": false,
    "status": "active",
    "quotaBytes": 5368709120,
    "usedBytes": 157286400,
    "totpEnabled": true,
    "createdAt": 1769000000000
  },
  "csrf": "3f9c0b5b0d0e4f5a8c1d2e3f4a5b6c7d"
}
```

Cabecera `Set-Cookie: np_session=...; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`.

**Errores**

| Estado | Código | Cuándo |
|---|---|---|
| 400 | `BAD_REQUEST` | JSON inválido o cuerpo demasiado grande (413) |
| 401 | `UNAUTHORIZED` | Usuario/contraseña incorrectos o cuenta deshabilitada |
| 401 | `2FA_REQUIRED` | La cuenta tiene 2FA y no se envió `totpCode` |
| 423 | `LOCKED` | Cuenta bloqueada 15 min; incluye `retryAfterSec` |
| 429 | `RATE_LIMITED` | 20 intentos/15 min por IP o 10/15 min por IP+usuario |

**Respuesta 401 con 2FA pendiente**

```json
{ "error": { "code": "2FA_REQUIRED", "message": "Se requiere el codigo de verificacion 2FA" } }
```

**Respuesta 423**

```json
{
  "error": {
    "code": "LOCKED",
    "message": "Cuenta bloqueada temporalmente por intentos fallidos",
    "retryAfterSec": 842
  }
}
```

### `POST /api/auth/token`

Público. Igual que el login pero devuelve un token Bearer (sesión de tipo `api`); no crea
cookie.

**Cuerpo:** `{username, password, totpCode?}` (mismos campos y errores que login).

**Respuesta 200**

```json
{
  "token": "3mTq8...base64url...",
  "expiresAt": 1776862400000,
  "user": { "id": 2, "username": "ana", "displayName": "Ana Pérez", "isAdmin": false,
            "status": "active", "quotaBytes": 5368709120, "usedBytes": 157286400,
            "totpEnabled": true, "createdAt": 1769000000000 }
}
```

### `POST /api/auth/logout`

Autenticado. Revoca la sesión actual y borra la cookie.

**Respuesta 204** sin cuerpo.

### `GET /api/auth/me`

Autenticado. Devuelve el usuario y el token CSRF de la sesión.

**Respuesta 200**

```json
{
  "user": { "id": 2, "username": "ana", "displayName": "Ana Pérez", "email": "ana@example.com",
            "isAdmin": false, "status": "active", "quotaBytes": 5368709120,
            "usedBytes": 157286400, "totpEnabled": true, "createdAt": 1769000000000 },
  "csrf": "3f9c0b5b0d0e4f5a8c1d2e3f4a5b6c7d"
}
```

### `POST /api/auth/password`

Autenticado. Cambia la contraseña y **revoca todas las demás sesiones**.

**Cuerpo:** `{ "currentPassword": "...", "newPassword": "..." }`.

Requisitos de `newPassword`: 12–1024 caracteres, al menos dos clases de caracteres y no
estar en la lista de contraseñas comunes.

**Respuesta 204**. Errores: `401 UNAUTHORIZED` (contraseña actual incorrecta),
`400 BAD_REQUEST` (política de contraseña).

### `GET /api/auth/sessions`

Autenticado. Lista las sesiones activas del usuario.

**Respuesta 200**

```json
{
  "sessions": [
    { "id": "9c5e...sha256...", "kind": "web", "ip": "192.168.1.42",
      "userAgent": "Mozilla/5.0 ...", "createdAt": 1769100000000,
      "lastSeen": 1769101000000, "current": true },
    { "id": "a1b2...sha256...", "kind": "api", "ip": "192.168.1.50",
      "userAgent": "NubePrivada-Sync/1.0", "createdAt": 1769000000000,
      "lastSeen": 1769100500000, "current": false }
  ]
}
```

### `DELETE /api/auth/sessions/:id`

Autenticado. Revoca una sesión propia. `:id` es el `id` devuelto por el listado.

**Respuesta 204**. Errores: `404 NOT_FOUND` si la sesión no existe o no es del usuario.

### `POST /api/auth/2fa/setup`

Autenticado. Genera un secreto TOTP y 10 códigos de recuperación. **Los códigos se
muestran una sola vez** y no se pueden volver a obtener; el 2FA queda desactivado hasta
confirmar con `enable`.

Si el 2FA **ya está activo**, es una reconfiguración: exige re-autenticación con
`{ "password": "..." }` (contraseña actual) y la operación se audita como `2fa.setup`. Sin
contraseña o con contraseña incorrecta responde `401 UNAUTHORIZED`.

**Cuerpo (opcional):** `{ "password": "..." }` — obligatorio si `totpEnabled` ya era `true`.

**Respuesta 200**

```json
{
  "secret": "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
  "otpauthUrl": "otpauth://totp/Nube%20Privada%3Aana?secret=...&issuer=Nube+Privada&algorithm=SHA1&digits=6&period=30",
  "recoveryCodes": ["WTM44-TK6XK", "Q7ZKA-3MNPW", "..."]
}
```

Errores: `401 UNAUTHORIZED` (reconfiguración sin contraseña o contraseña incorrecta).

### `POST /api/auth/2fa/enable`

Autenticado. Confirma la configuración con un código TOTP válido.

**Cuerpo:** `{ "code": "123456" }` → **204**. Errores: `400 BAD_REQUEST` (falta código o
no hay configuración pendiente), `401 UNAUTHORIZED` (código inválido).

### `POST /api/auth/2fa/disable`

Autenticado. Desactiva 2FA y borra secreto y códigos; exige contraseña.

**Cuerpo:** `{ "password": "..." }` → **204**. Errores: `401 UNAUTHORIZED`.

### `POST /api/auth/register`

Público **solo si** `registrationEnabled=true` en la configuración; en caso contrario
responde `403 FORBIDDEN`. Crea el usuario, inicia sesión y devuelve `{user, csrf}` con
estado `201` y cookie.

**Cuerpo:** `{username, password, displayName?, email?}`.

Errores: `403 FORBIDDEN` (registro desactivado), `400 BAD_REQUEST` (validación),
`409 CONFLICT` (usuario existente).

---

## 4. Archivos y carpetas

Todas las rutas exigen sesión y CSRF en métodos mutantes. Todos los objetos están
aislados por usuario: un ID de otro usuario responde `404`.

### 4.1 Objetos

**Archivo**

```json
{
  "kind": "file",
  "id": 42,
  "name": "informe.pdf",
  "size": 1572864,
  "mime": "application/pdf",
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "version": 3,
  "folderId": 7,
  "createdAt": 1769000000000,
  "updatedAt": 1769100000000
}
```

**Carpeta**

```json
{
  "kind": "folder",
  "id": 7,
  "name": "Contabilidad",
  "parentId": null,
  "createdAt": 1769000000000,
  "updatedAt": 1769000000000
}
```

### `GET /api/files?folderId=`

Lista el contenido de una carpeta (o de la raíz si se omite `folderId`).

**Consulta:** `folderId` (opcional, entero; `0` o vacío = raíz).

**Respuesta 200**

```json
{
  "folder": { "id": 7, "name": "Contabilidad" },
  "breadcrumb": [
    { "id": 1, "name": "Documentos" },
    { "id": 7, "name": "Contabilidad" }
  ],
  "items": [
    { "kind": "folder", "id": 9, "name": "2025", "parentId": 7,
      "createdAt": 1769000000000, "updatedAt": 1769000000000 },
    { "kind": "file", "id": 42, "name": "informe.pdf", "size": 1572864,
      "mime": "application/pdf", "sha256": "9f86...a08", "version": 3,
      "folderId": 7, "createdAt": 1769000000000, "updatedAt": 1769100000000 }
  ],
  "quota": { "used": 157286400, "quota": 5368709120 }
}
```

Errores: `404 NOT_FOUND` (carpeta inexistente o ajena).

### `POST /api/files/folders`

Crea una carpeta.

**Cuerpo:** `{ "name": "2026", "parentId": 7 }` (`parentId` opcional; omitido = raíz).

**Respuesta 201**

```json
{ "folder": { "id": 10, "name": "2026", "parentId": 7,
              "createdAt": 1769100000000, "updatedAt": 1769100000000 } }
```

Errores: `400 BAD_REQUEST` (nombre inválido), `409 CONFLICT` (ya existe una carpeta con
ese nombre en el destino), `404 NOT_FOUND` (carpeta padre inexistente).

### `PATCH /api/files/folders/:id`

Renombra y/o mueve una carpeta. Un movimiento no puede crear ciclos.

**Cuerpo:** `{ "name": "2026-Q1" }` y/o `{ "parentId": 3 }` (`parentId: null` mueve a la
raíz).

**Respuesta 200:** `{ "folder": { ... } }`.

Errores: `400 BAD_REQUEST` (mover dentro de sí misma), `404 NOT_FOUND`,
`409 CONFLICT` (nombre duplicado en destino).

### `DELETE /api/files/folders/:id`

Mueve a la papelera la carpeta **y todo su contenido** en cascada (archivos y
subcarpetas). No libera espacio de disco hasta la purga.

**Respuesta 204**. Errores: `404 NOT_FOUND`.

### 4.2 Subida por trozos

Flujo: `init` → `PUT` de cada trozo → `complete`. Los trozos deben enviarse completos y
en cualquier orden; no se acepta repetir un índice. Las subidas caducan a las 24 h.
La reanudación consiste en consultar los índices ya recibidos en la respuesta de `PUT` y
enviar los que falten; `init` siempre crea una subida nueva.

#### `POST /api/files/upload/init`

**Cuerpo**

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `name` | string | sí | Nombre final (validado) |
| `folderId` | int/null | no | Carpeta destino (omitido/null = raíz) |
| `size` | int | sí | Tamaño exacto en bytes (≥ 0) |
| `mime` | string | no | Tipo MIME (≤ 255) |
| `sha256` | string | no | SHA-256 hex del contenido; se verifica al completar |
| `fileId` | int | no | Archivo existente para crear una **nueva versión** |
| `baseVersion` | int | no | Versión esperada; si no coincide → 409 |

**Petición**

```json
{
  "name": "informe.pdf",
  "folderId": 7,
  "size": 1572864,
  "mime": "application/pdf",
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
}
```

**Respuesta 201**

```json
{ "uploadId": "3f2a9c0d8b7e6f5a4c3b2a190807f6e5", "chunkSize": 1048576,
  "totalChunks": 2, "nextChunk": 0 }
```

Errores: `400 BAD_REQUEST` (nombre/tamaño/mime/sha inválidos), `404 NOT_FOUND` (carpeta o
archivo base), `409 CONFLICT` (`serverFile` con el archivo que ya usa ese nombre o
versión desactualizada), `409 QUOTA_EXCEEDED`, `413 PAYLOAD_TOO_LARGE`
(`maxUploadBytes`).

#### `PUT /api/files/upload/:uploadId/chunks/:index`

Sube un trozo binario. `index` va de `0` a `totalChunks-1`; todos los trozos salvo el
último deben medir exactamente `chunkSize`; el último, `size - index*chunkSize`.

**Cabeceras:** `Content-Type: application/octet-stream`, `X-CSRF-Token: ...`.

**Cuerpo:** bytes crudos del trozo.

**Respuesta 200**

```json
{ "received": [0, 1], "complete": true }
```

Errores: `400 BAD_REQUEST` (índice inválido, trozo repetido o tamaño incorrecto),
`404 NOT_FOUND` (subida inexistente, ajena o caducada), `413 PAYLOAD_TOO_LARGE`.

#### `POST /api/files/upload/:uploadId/complete`

Cifra y consolida la subida. Verifica que estén todos los trozos, el tamaño total y el
SHA-256 declarado; cifra el contenido y crea (o versiona) el archivo. Aplica la retención
de versiones.

**Cuerpo:** vacío.

**Respuesta 201**

```json
{ "file": { "id": 42, "name": "informe.pdf", "size": 1572864, "mime": "application/pdf",
            "sha256": "9f86...a08", "version": 1, "folderId": 7,
            "createdAt": 1769100000000, "updatedAt": 1769100000000 } }
```

Errores: `400 BAD_REQUEST` (faltan trozos; incluye `received`; tamaño o SHA-256 no
coinciden), `404 NOT_FOUND` (subida o archivo base inexistente), `409 CONFLICT`
(`serverFile` con el estado del servidor si cambió la versión, o nombre duplicado),
`500 INTERNAL` (fallo al cifrar).

#### `DELETE /api/files/upload/:uploadId`

Cancela una subida y borra sus trozos. **204**. Es idempotente: no falla si no existe.

### 4.3 Lectura y descarga

#### `GET /api/files/:id`

**Respuesta 200:** `{ "file": { ... } }`. Errores: `404 NOT_FOUND`.

#### `GET /api/files/:id/download`

Descarga el contenido descifrado. Soporta `Range`.

**Consulta opcional:** `version` (entero) para descargar una versión histórica.

**Cabeceras de respuesta:** `Content-Type`, `Content-Disposition: attachment; ...`,
`Accept-Ranges: bytes`, `Content-Length` (o `Content-Range` en 206), `nosniff` y
`Cache-Control: no-store` (el contenido descifrado no debe quedar en cachés).

Estados: `200` (completo), `206 Partial Content` (con `Range`), `404 NOT_FOUND`.

**Ejemplo de rango**

```http
GET /api/files/42/download HTTP/1.1
Range: bytes=0-1023
```

```http
HTTP/1.1 206 Partial Content
Content-Range: bytes 0-1023/1572864
Content-Length: 1024
```

#### `GET /api/files/:id/preview`

Igual que la descarga pero inline y solo para una **allowlist cerrada** de tipos seguros:
`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/bmp`,
`text/plain`, `text/markdown`, `text/csv`, `application/json`, `application/pdf`,
`video/mp4`, `video/webm`, `audio/mpeg`, `audio/ogg`. **Nunca** se sirven inline `text/html`
ni `image/svg+xml`. Responde con `Content-Disposition: inline`, `Cache-Control: no-store` y
`CSP: default-src 'none'; sandbox`; para PDF, además, `X-Frame-Options: SAMEORIGIN` y
`frame-ancestors 'self'` para permitir el visor embebido del panel. Otros tipos → `415` con
`code: BAD_REQUEST`.

### 4.4 Modificación y borrado

#### `PATCH /api/files/:id`

Renombra y/o mueve el archivo. **Cuerpo:** `{ "name": "..." }` y/o
`{ "folderId": 7 }` (`null` = raíz).

**Respuesta 200:** `{ "file": { ... } }`.

Errores: `400 BAD_REQUEST`, `404 NOT_FOUND` (archivo o carpeta destino), `409 CONFLICT`
(nombre duplicado en destino).

#### `DELETE /api/files/:id`

Mueve el archivo a la papelera y descuenta su tamaño de la cuota usada. **204**.

### 4.5 Versiones

#### `GET /api/files/:id/versions`

**Respuesta 200**

```json
{
  "versions": [
    { "version": 3, "size": 1572864, "sha256": "9f86...a08",
      "createdAt": 1769100000000, "current": true },
    { "version": 2, "size": 1400000, "sha256": "1a2b...c3d4",
      "createdAt": 1769050000000, "current": false }
  ]
}
```

#### `POST /api/files/:id/versions/:version/restore`

Restaura una versión como **nueva versión** (no se pierde el historial). Crea una nueva
DEK y un nuevo blob a partir del contenido histórico. **Respuesta 200:** `{ "file": ... }`.

Errores: `404 NOT_FOUND` (archivo o versión), `500 INTERNAL`.

### 4.6 Sincronización

#### `GET /api/sync/changes?since=0&limit=500`

Feed incremental de cambios del usuario, ordenado por `seq` ascendente. Cada cambio tiene
un `seq` monótono por usuario.

**Consulta:** `since` (entero ≥ 0, por defecto 0), `limit` (1–1000, por defecto 500).

**Respuesta 200**

```json
{
  "cursor": 118,
  "hasMore": false,
  "changes": [
    { "seq": 117, "kind": "file", "action": "upsert", "id": 42, "name": "informe.pdf",
      "parentId": 7, "size": 1572864, "mime": "application/pdf",
      "sha256": "9f86...a08", "version": 3, "updatedAt": 1769100000000 },
    { "seq": 118, "kind": "folder", "action": "delete", "id": 9, "name": "2025",
      "parentId": 7, "size": null, "mime": null, "sha256": null,
      "version": null, "updatedAt": null }
  ]
}
```

`action` ∈ `upsert` | `delete`. Si la entidad fue purgada definitivamente, los campos de
contenido (`name`, `size`, etc.) pueden ser `null`; el cliente debe tratar `delete` como
"eliminar localmente". Para paginar: repetir con `since=cursor` mientras `hasMore=true`.

Errores: `400 BAD_REQUEST` (`since` inválido).

### 4.7 Búsqueda

#### `GET /api/search?q=`

Busca por nombre (sin distinguir mayúsculas) entre archivos y carpetas activos del
usuario. Devuelve como máximo 200 elementos, archivos primero.

**Respuesta 200**

```json
{
  "items": [
    { "kind": "file", "id": 42, "name": "informe.pdf", "size": 1572864,
      "mime": "application/pdf", "sha256": "9f86...a08", "version": 3,
      "folderId": 7, "createdAt": 1769000000000, "updatedAt": 1769100000000 },
    { "kind": "folder", "id": 7, "name": "Contabilidad", "parentId": null,
      "createdAt": 1769000000000, "updatedAt": 1769000000000 }
  ]
}
```

`q` vacío devuelve `{"items":[]}`.

### 4.8 Papelera

#### `GET /api/trash`

**Respuesta 200**

```json
{
  "items": [
    { "kind": "file", "id": 42, "name": "informe.pdf", "size": 1572864,
      "deletedAt": 1769120000000 },
    { "kind": "folder", "id": 9, "name": "2025", "size": null,
      "deletedAt": 1769110000000 }
  ]
}
```

Los elementos se purgan automáticamente tras `trashRetentionDays` (30 días por defecto).

#### `POST /api/trash/:kind/:id/restore`

`kind` ∈ `file` | `folder`. Restaura el elemento y, si hace falta, sus carpetas
ancestras, en su ubicación original. **204**.

Errores: `400 BAD_REQUEST` (`kind` inválido), `404 NOT_FOUND` (no está en la papelera),
`409 CONFLICT` (ya existe un elemento con ese nombre en el destino).

#### `DELETE /api/trash/:kind/:id`

Purga definitivamente un elemento **que esté en la papelera** (y su contenido si es
carpeta), libera espacio y borra blobs. **204**.

Errores: `400 BAD_REQUEST` (elemento activo: solo se purga lo que está en la papelera),
`404 NOT_FOUND`, `409 CONFLICT` (carpeta con archivos activos: restáurelos o bórrelos
primero).

#### `POST /api/trash/empty`

Vacía toda la papelera del usuario. **204**.

---

## 5. Enlaces compartidos

### 5.1 Gestión por el propietario (autenticado)

#### `POST /api/shares`

Crea un enlace público a un archivo propio.

**Cuerpo**

| Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|
| `fileId` | int | sí | Archivo activo del usuario |
| `password` | string | no | Contraseña opcional del enlace (8–1024 caracteres si se indica) |
| `expiresInHours` | int | no | 1–8760; omitido = sin caducidad |
| `maxDownloads` | int | no | 1–100000; omitido = sin límite |

**Petición**

```json
{ "fileId": 42, "password": "solo-para-ana", "expiresInHours": 168, "maxDownloads": 10 }
```

**Respuesta 201**

```json
{
  "share": {
    "id": 5,
    "url": "https://localhost:8443/s/7c9d2a...token...",
    "token": "7c9d2a...token...",
    "expiresAt": 1769704800000,
    "maxDownloads": 10
  }
}
```

El `token` solo se muestra aquí (en la base se guarda su SHA-256); guárdelo para
compartir el enlace.

Errores: `400 BAD_REQUEST` (parámetros fuera de rango), `404 NOT_FOUND` (archivo ajeno o
inexistente).

#### `GET /api/shares`

**Respuesta 200**

```json
{
  "shares": [
    { "id": 5, "fileId": 42, "name": "informe.pdf", "size": 1572864,
      "requiresPassword": true, "expiresAt": 1769704800000, "maxDownloads": 10,
      "downloadCount": 3, "createdAt": 1769100000000, "revokedAt": null }
  ]
}
```

Incluye enlaces revocados (`revokedAt` distinto de `null`).

#### `DELETE /api/shares/:id`

Revoca un enlace propio. **204** (idempotente). Errores: `404 NOT_FOUND`.

### 5.2 Acceso público (sin sesión)

#### `GET /api/public/shares/:token`

**Respuesta 200**

```json
{
  "name": "informe.pdf",
  "size": 1572864,
  "mime": "application/pdf",
  "kind": "file",
  "requiresPassword": true,
  "expiresAt": 1769704800000,
  "maxDownloads": 10,
  "allowDownload": true
}
```

`maxDownloads` es `null` si el enlace no tiene límite de descargas. `allowDownload` pasa a
`false` cuando el contador alcanzó el máximo (la información del enlace sigue siendo
visible, pero la descarga responde `403`).

Errores: `404 NOT_FOUND` (token inválido, revocado, caducado o archivo no disponible).

#### `POST /api/public/shares/:token/unlock`

Valida la contraseña del enlace y deja una cookie firmada `np_share` (1 h,
`SameSite=Lax`) que autoriza la descarga.

**Cuerpo:** `{ "password": "solo-para-ana" }` → **204** + `Set-Cookie: np_share=...`.

Errores: `401 UNAUTHORIZED` (contraseña incorrecta), `404 NOT_FOUND`, `429 RATE_LIMITED`
(más de 10 intentos en 15 minutos para el mismo enlace e IP; incluye `retryAfterSec`).

#### `GET /api/public/shares/:token/download`

Descarga el archivo si el enlace es válido y, cuando tiene contraseña, si existe la
cookie `np_share` correspondiente. Incrementa el contador de descargas de forma atómica
(no se supera `maxDownloads`). Soporta `Range` y responde con las mismas cabeceras que
`GET /api/files/:id/download`.

Estados: `200`/`206` (descarga), `401 UNAUTHORIZED` (falta desbloqueo), `403 FORBIDDEN`
(descargas agotadas), `404 NOT_FOUND` (enlace no disponible).

### 5.3 Páginas públicas

- `GET /s/:token` → sirve `public/share.html` (la página pide la contraseña si hace falta
  y descarga el archivo).
- `GET /compartido` → alias de la misma página.

---

## 6. Administración

Todos los endpoints exigen `isAdmin = true`; en caso contrario `403 FORBIDDEN`. Un
administrador no puede deshabilitarse, quitarse el rol ni eliminarse a sí mismo.

### `GET /api/admin/users`

**Respuesta 200:** `{ "users": [ { ...usuario público... } ] }` con los mismos campos que
`GET /api/auth/me`. Nunca incluye hashes, secretos TOTP ni códigos de recuperación.

### `POST /api/admin/users`

**Cuerpo:** `{username, password, displayName?, email?, isAdmin?, quotaBytes?}`.
`quotaBytes` omitido usa `settings.default_quota_bytes`.

**Respuesta 201:** `{ "user": { ... } }`. Errores: `400 BAD_REQUEST`, `409 CONFLICT`.

### `PATCH /api/admin/users/:id`

**Cuerpo (todos opcionales):**
`{displayName?, email?, quotaBytes?, status?, isAdmin?, password?}`.
`status` ∈ `active` | `disabled`; al deshabilitar se revocan todas las sesiones.
Cambiar `password` aplica la política de contraseñas y **revoca todas las sesiones del
usuario** (si un administrador cambia la suya propia, conserva la sesión actual).

**Respuesta 200:** `{ "user": { ... } }`.

Errores: `400 BAD_REQUEST`, `403 FORBIDDEN` (auto-degradarse/deshabilitarse),
`404 NOT_FOUND`.

### `DELETE /api/admin/users/:id`

**Deshabilita** la cuenta (no borra datos ni archivos) y revoca sus sesiones. **204**.

Errores: `403 FORBIDDEN` (la propia cuenta), `404 NOT_FOUND`.

### `GET /api/admin/stats`

**Respuesta 200**

```json
{
  "users": 4,
  "files": 128,
  "folders": 22,
  "bytesUsed": 734003200,
  "shares": 3,
  "diskFree": 412345678901,
  "diskTotal": 999999999999,
  "uptimeSec": 86400
}
```

`files` y `folders` cuentan solo elementos activos; `bytesUsed` suma `used_bytes` de todos
los usuarios; `diskFree`/`diskTotal` describen el volumen del `dataDir` (0 si no se puede
consultar).

### `GET /api/admin/audit?limit=200&offset=0`

**Respuesta 200**

```json
{
  "entries": [
    {
      "id": 902,
      "ts": 1769100000000,
      "userId": 2,
      "username": "ana",
      "ip": "192.168.1.42",
      "action": "login.success",
      "target": "user:2",
      "detail": "{\"kind\":\"web\"}",
      "prevHmac": "5e2f...",
      "hmac": "a91c..."
    }
  ],
  "total": 902
}
```

`detail` es el JSON canónico serializado o `null`. Los campos se acotan antes de calcular
el HMAC: `action`/`username`/`ip` a 64 caracteres, `target` a 200 y `detail` a 4096. Los
eventos más comunes:
`login.success`, `login.fail`, `login.locked`, `logout`, `password.change`,
`session.revoke`, `2fa.enable`, `2fa.disable`, `register`, `admin.user.create`,
`admin.user.update`, `admin.user.delete`, `file.upload`, `file.update`, `file.delete`,
`file.restoreVersion`, `folder.create`, `folder.update`, `folder.delete`,
`trash.restore`, `trash.purge`, `trash.empty`, `share.create`, `share.revoke`.

### `GET /api/admin/audit/verify`

Verifica la cadena HMAC completa.

**Respuesta 200 (cadena íntegra)**

```json
{ "ok": true, "checked": 902, "brokenAt": null }
```

**Respuesta 200 (cadena rota)**

```json
{ "ok": false, "checked": 417, "brokenAt": 418 }
```

`brokenAt` es el `id` de la primera entrada que no verifica. Una cadena rota es un
incidente de seguridad: consulte `docs/SEGURIDAD.md` §7.

---

## 7. Páginas estáticas

Servidas desde `public/` (sin sesión; la propia página pide login si hace falta):

| Ruta | Archivo |
|---|---|
| `GET /` | `public/index.html` (panel) |
| `GET /login` | `public/login.html` |
| `GET /s/:token` y `GET /compartido` | `public/share.html` |
| Resto de `public/` | archivo correspondiente (JS, CSS, SVG) |

Las páginas HTML se sirven con CSP estricta, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer` y `Cache-Control: no-store`. Cualquier ruta fuera de
`public/` o inexistente devuelve `404` en JSON con `code: NOT_FOUND`.

---

## 8. Flujo completo de ejemplo

Autenticación → listado → subida por trozos → descarga → enlace compartido.

### 8.1 Con `curl.exe` (Windows 11)

> El certificado es autofirmado. Mientras no esté instalado en el almacén de confianza,
> use `-k` **solo en pruebas locales**. En producción instale el certificado
> (`Import-Certificate ... Cert:\CurrentUser\Root`) y elimine `-k`.

```powershell
$B = 'https://localhost:8443'
$C = 'cookies.txt'
Remove-Item $C -ErrorAction SilentlyContinue

# 1) Login (guarda la cookie y devuelve el csrf)
curl.exe -k -s -c $C -H "Content-Type: application/json" `
  -d '{\"username\":\"ana\",\"password\":\"MiClaveSegura#2026\",\"totpCode\":\"123456\"}' `
  "$B/api/auth/login"
```

```json
{ "user": { "id": 2, "username": "ana", "...": "..." }, "csrf": "3f9c0b5b0d0e4f5a8c1d2e3f4a5b6c7d" }
```

```powershell
$csrf = '3f9c0b5b0d0e4f5a8c1d2e3f4a5b6c7d'

# 2) Listar la raíz
curl.exe -k -s -b $C "$B/api/files"

# 3) Iniciar subida (1,5 MiB => 2 trozos con chunkSize 1 MiB)
curl.exe -k -s -b $C -H "Content-Type: application/json" -H "X-CSRF-Token: $csrf" `
  -d '{\"name\":\"informe.pdf\",\"folderId\":null,\"size\":1572864,\"mime\":\"application/pdf\"}' `
  "$B/api/files/upload/init"
```

```json
{ "uploadId": "3f2a9c0d8b7e6f5a4c3b2a190807f6e5", "chunkSize": 1048576, "totalChunks": 2, "nextChunk": 0 }
```

```powershell
$U = '3f2a9c0d8b7e6f5a4c3b2a190807f6e5'
$bytes = [IO.File]::ReadAllBytes('C:\datos\informe.pdf')
$chunkSize = 1048576
for ($i = 0; $i -lt 2; $i++) {
  $offset = $i * $chunkSize
  $len = [Math]::Min($chunkSize, $bytes.Length - $offset)
  $part = New-Object byte[] $len
  [Array]::Copy($bytes, $offset, $part, 0, $len)
  [IO.File]::WriteAllBytes("part$i.bin", $part)

  # 4) Subir cada trozo (bytes crudos)
  curl.exe -k -s -b $C -X PUT -H "Content-Type: application/octet-stream" `
    -H "X-CSRF-Token: $csrf" --data-binary "@part$i.bin" `
    "$B/api/files/upload/$U/chunks/$i"
}
```

```json
{ "received": [0], "complete": false }
{ "received": [0, 1], "complete": true }
```

```powershell
# 5) Completar (cifra y crea el archivo)
curl.exe -k -s -b $C -X POST -H "X-CSRF-Token: $csrf" "$B/api/files/upload/$U/complete"
```

```json
{ "file": { "id": 42, "name": "informe.pdf", "size": 1572864, "version": 1, "folderId": null, "...": "..." } }
```

```powershell
# 6) Descargar
curl.exe -k -s -b $C -OJ "$B/api/files/42/download"

# 7) Compartir con contraseña, caducidad de 7 días y 10 descargas
curl.exe -k -s -b $C -H "Content-Type: application/json" -H "X-CSRF-Token: $csrf" `
  -d '{\"fileId\":42,\"password\":\"solo-para-ana\",\"expiresInHours\":168,\"maxDownloads\":10}' `
  "$B/api/shares"
```

```json
{ "share": { "id": 5, "url": "https://localhost:8443/s/7c9d...", "token": "7c9d...", "expiresAt": 1769704800000, "maxDownloads": 10 } }
```

```powershell
# 8) Acceso público: info, desbloqueo y descarga (sin cookie de sesión)
$T = '7c9d...'
curl.exe -k -s "$B/api/public/shares/$T"
curl.exe -k -s -c share-cookies.txt -H "Content-Type: application/json" `
  -d '{\"password\":\"solo-para-ana\"}' "$B/api/public/shares/$T/unlock"
curl.exe -k -s -b share-cookies.txt -OJ "$B/api/public/shares/$T/download"
```

### 8.2 Con PowerShell (`Invoke-RestMethod`)

```powershell
$B = 'https://localhost:8443'
$skip = @{ SkipCertificateCheck = $true }   # quitar cuando el certificado esté confiado

# 1) Login: guarda la sesión y el CSRF
$login = Invoke-RestMethod -Method Post -Uri "$B/api/auth/login" -ContentType 'application/json' `
  -Body (@{ username = 'ana'; password = 'MiClaveSegura#2026'; totpCode = '123456' } | ConvertTo-Json) `
  -SessionVariable ses @skip
$csrf = $login.csrf
$H = @{ 'X-CSRF-Token' = $csrf }

# 2) Listar la raíz
$root = Invoke-RestMethod -Uri "$B/api/files" -WebSession $ses @skip

# 3) Iniciar subida
$file = 'C:\datos\informe.pdf'
$bytes = [IO.File]::ReadAllBytes($file)
$sha = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
$init = Invoke-RestMethod -Method Post -Uri "$B/api/files/upload/init" -ContentType 'application/json' `
  -Body (@{ name = 'informe.pdf'; folderId = $null; size = $bytes.Length;
            mime = 'application/pdf'; sha256 = $sha } | ConvertTo-Json) `
  -WebSession $ses -Headers $H @skip

# 4) Subir trozos (bytes crudos)
for ($i = 0; $i -lt $init.totalChunks; $i++) {
  $offset = $i * $init.chunkSize
  $len = [Math]::Min($init.chunkSize, $bytes.Length - $offset)
  $part = New-Object byte[] $len
  [Array]::Copy($bytes, $offset, $part, 0, $len)
  $res = Invoke-RestMethod -Method Put `
    -Uri "$B/api/files/upload/$($init.uploadId)/chunks/$i" `
    -Body $part -ContentType 'application/octet-stream' `
    -WebSession $ses -Headers $H @skip
}

# 5) Completar
$done = Invoke-RestMethod -Method Post `
  -Uri "$B/api/files/upload/$($init.uploadId)/complete" -WebSession $ses -Headers $H @skip

# 6) Descargar
Invoke-WebRequest -Uri "$B/api/files/$($done.file.id)/download" `
  -OutFile 'C:\datos\informe-descargado.pdf' -WebSession $ses @skip

# 7) Crear enlace compartido
$share = Invoke-RestMethod -Method Post -Uri "$B/api/shares" -ContentType 'application/json' `
  -Body (@{ fileId = $done.file.id; password = 'solo-para-ana';
            expiresInHours = 168; maxDownloads = 10 } | ConvertTo-Json) `
  -WebSession $ses -Headers $H @skip
$share.share.url

# 8) Acceso público
$info = Invoke-RestMethod -Uri "$B/api/public/shares/$($share.share.token)" @skip
$pub = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Invoke-RestMethod -Method Post -Uri "$B/api/public/shares/$($share.share.token)/unlock" `
  -ContentType 'application/json' -Body '{"password":"solo-para-ana"}' `
  -WebSession $pub @skip
Invoke-WebRequest -Uri "$B/api/public/shares/$($share.share.token)/download" `
  -OutFile 'C:\datos\descarga-publica.pdf' -WebSession $pub @skip
```

### 8.3 Flujo con token Bearer (agente de sync)

```powershell
$B = 'https://localhost:8443'
$tok = (Invoke-RestMethod -Method Post -Uri "$B/api/auth/token" -ContentType 'application/json' `
  -Body '{"username":"ana","password":"MiClaveSegura#2026"}' @skip).token
$Auth = @{ Authorization = "Bearer $tok" }

# Feed de cambios y descarga sin cookie ni CSRF
Invoke-RestMethod -Uri "$B/api/sync/changes?since=0&limit=500" -Headers $Auth @skip
Invoke-WebRequest -Uri "$B/api/files/42/download" -Headers $Auth -OutFile 'informe.pdf' @skip
```

Con Bearer no se envía `X-CSRF-Token`: el token no viaja en una cookie y el navegador no
lo adjunta automáticamente.

---

## 9. Anexo: recetas rápidas

| Objetivo | Petición |
|---|---|
| Comprobar que el servidor vive | `GET /api/health` |
| Saber quién soy y mi CSRF | `GET /api/auth/me` |
| Renombrar archivo | `PATCH /api/files/42` `{"name":"nuevo.pdf"}` |
| Mover carpeta a la raíz | `PATCH /api/files/folders/7` `{"parentId":null}` |
| Recuperar un archivo borrado | `POST /api/trash/file/42/restore` |
| Vaciar papelera | `POST /api/trash/empty` |
| Revocar un enlace | `DELETE /api/shares/5` |
| Verificar auditoría | `GET /api/admin/audit/verify` |
| Estadísticas | `GET /api/admin/stats` |

Para operaciones administrativas fuera del API (crear el primer administrador, restablecer
contraseñas, respaldar/restaurar) use `server/cli.js`; consulte `README.md` y
`docs/DESPLIEGUE.md`.
