# Seguridad de Nube Privada v1.0.0

Documento de referencia sobre el modelo de seguridad de la Nube Privada: qué protege,
cómo lo protege y qué queda fuera de su alcance. Está alineado con `docs/CONTRATO.md` y
con la implementación de `server/`. La revisión independiente de la versión 1.0.0 se
documenta en `docs/REVISION-SEGURIDAD.md`.

---

## 1. Resumen ejecutivo

Nube Privada es un servicio de archivos autoalojado, multiusuario, que se ejecuta en el
equipo del propio usuario (Windows 11, Node.js 24, sin dependencias npm). Toda la
persistencia vive en un directorio de datos (`dataDir`, por defecto
`%LOCALAPPDATA%\NubePrivada`): blobs cifrados, base SQLite, llave maestra, certificados y
logs.

El diseño aplica tres ideas centrales:

1. **Cifrado en reposo por diseño.** El contenido de los archivos se cifra con
   AES-256-GCM por trozos, con una DEK aleatoria por versión, envuelta con una KEK
   derivada de la llave maestra. Nombres de archivos y carpetas, secretos TOTP y códigos
   de recuperación también se cifran o se guardan como HMAC. La base de datos, por sí
   sola, no revela contenido ni nombres.
2. **Identidad y autorización explícitas.** Sesiones revocables, contraseñas con scrypt,
   CSRF en toda mutación por cookie, bloqueo por intentos fallidos, 2FA TOTP opcional con
   códigos de recuperación, cuotas por usuario y aislamiento estricto de datos por
   `user_id`.
3. **Trazabilidad.** Cada acción sensible se registra en una cadena de auditoría con
   HMAC encadenado: alterar o borrar una entrada intermedia rompe la cadena y la
   verificación lo detecta.

**Lo que Nube Privada v1 NO es:** no es un servicio de extremo a extremo (E2EE). El
servidor descifra el contenido para servirlo y custodia la llave maestra. Quien controle
el proceso, el equipo o el directorio de datos con su llave maestra puede leer todo. El
cifrado en reposo protege frente al robo de la base de datos o de los blobs, no frente a
un administrador malicioso, malware con acceso al proceso o el robo del equipo completo
sin protecciones adicionales (BitLocker, DPAPI/TPM, cuentas separadas).

---

## 2. Principios de diseño

- **Defensa en profundidad.** Ningún control es único: TLS en tránsito, cifrado en
  reposo, autorización por objeto, validación de entrada, cabeceras del navegador,
  auditoría y controles operativos (ACL, firewall, copias).
- **Mínimo privilegio.** Cada usuario solo ve sus propios archivos y carpetas; el panel de
  administración gestiona cuentas, cuotas, estado y auditoría, pero no expone contenido de
  otros usuarios. Los procesos se ejecutan con la cuenta del usuario que arranca el
  servidor, sin servicios de sistema.
- **El servidor ve los datos.** El cifrado es en reposo. En tránsito se usa TLS; en
  memoria y durante la descarga el contenido es texto plano. Por eso el equipo, la
  cuenta de Windows y la llave maestra son parte de la superficie de confianza.
- **Superficie mínima.** Cero dependencias npm: solo módulos nativos de Node
  (`node:crypto`, `node:sqlite`, `node:https`, `node:fs`, `node:stream`…). No hay cadena de
  suministro de terceros que auditar y no hay `node_modules`.
- **Separación de secretos.** De la llave maestra se derivan subclaves independientes por
  propósito (envoltura de DEK, metadatos, auditoría, tokens) con HKDF-SHA256. La
  exposición de una subclave no compromete automáticamente las demás.
- **Fallo seguro.** Ante un error no controlado se responde `INTERNAL` sin detalles;
  ante datos cifrados corruptos o manipulados, GCM rechaza el descifrado; si la llave
  maestra no corresponde a la base de datos, el servidor no arranca.
- **Integridad verificable.** AES-256-GCM autentica cada trozo; la cadena de auditoría
  autentica la secuencia de eventos; los respaldos autentican cada archivo con su ruta
  como AAD.

---

## 3. Activos y modelo de amenazas

### 3.1 Activos

| Activo | Dónde vive | Sensibilidad |
|---|---|---|
| Contenido de archivos | `<dataDir>/blobs/<xx>/<uid>/<version>.blob` (cifrado) | Crítica |
| Nombres de archivos y carpetas | columnas `name_enc`/`name_hash` de `files` y `folders` (cifrado + HMAC) | Alta |
| Contraseñas de usuarios | `users.pw_hash` (scrypt) | Crítica |
| Llave maestra | `<dataDir>/keys/master.key` (32 bytes, 0600) | Crítica |
| DEK por versión | `files.dek_wrapped`, `file_versions.dek_wrapped` (envueltas) | Crítica |
| Secretos TOTP y códigos de recuperación | `users.totp_secret_enc`, `users.recovery_codes` (cifrado/HMAC) | Alta |
| Sesiones y tokens API | `sessions.id`/`csrf` (token hasheado) | Alta |
| Enlaces compartidos | `shares.token_hash`, `shares.password_hash` (hasheados) | Alta |
| Auditoría | tabla `audit` (cadena HMAC) | Alta (evidencia) |
| Metadatos estructurales | árbol de carpetas, tamaños, fechas, cuentas (en claro en la DB) | Media |
| Llave de respaldo | archivo `.npbackup` cifrado con frase de paso | Crítica |

### 3.2 Actores y escenarios

1. **Atacante en la red local (LAN).** Escucha, intercepta o intenta fuerza bruta.
2. **Ladrón del disco o del equipo.** Se lleva el disco, el equipo apagado o una copia
   del directorio de datos.
3. **Ladrón de la base de datos.** Obtiene una copia de `nube.db` (por ejemplo, una copia
   de seguridad mal protegida o un backup de la carpeta equivocada).
4. **Atacante web.** Explota XSS, CSRF, clickjacking o session fixation contra el panel.
5. **Proveedor de nube externo.** Si el directorio de datos se guarda en OneDrive, Dropbox
   o similar, el proveedor (y quien comprometa esa cuenta) accede a los archivos
   sincronizados.
6. **Malware local o proceso comprometido.** Código malicioso con la sesión del usuario
   del servidor.
7. **Administrador malicioso o descuidado.** Alguien con control del servicio, del equipo
   o de la llave maestra.
8. **Usuario legítimo curioso/atacante interno.** Intenta acceder a datos de otro usuario
   manipulando IDs o rutas.
9. **Atacante que roba un respaldo.** Obtiene el archivo `.npbackup` y su frase de paso, o
   solo el archivo.
10. **Atacante que manipula los datos en reposo.** Altera blobs, filas o la auditoría.

### 3.3 Matriz amenaza → control → riesgo residual

| Amenaza | Controles principales | Riesgo residual |
|---|---|---|
| Interceptación en LAN | HTTPS obligatorio (TLS 1.2+, PFX o PEM), `Secure` en cookies, cabeceras `nosniff`, CSP, HSTS no aplicable a IP/autofirmado | Red con certificado falso y usuario que acepta la advertencia; no hay pinning estricto salvo CA instalada |
| Fuerza bruta / credential stuffing | scrypt (N=32768, r=8, p=1), límite 20 intentos/15 min por IP y 10/15 min por IP+usuario, bloqueo 15 min tras 5 fallos, 2FA opcional, respuesta uniforme | Contraseñas débiles, cuentas sin 2FA; el bloqueo (`LOCKED`) permite enumerar usuarios existentes con 5 intentos |
| Robo de blobs o del disco (sin la llave) | AES-256-GCM con AAD por trozo; nombres cifrados; DEKs envueltas | Si el equipo se roba con `master.key`, el cifrado no frena al atacante; el cifrado no cubre pagefile/memoria |
| Robo de la base de datos | Contraseñas scrypt, tokens y enlaces hasheados, nombres y TOTP cifrados, DEKs envueltas | Estructura (árbol, tamaños, fechas, usuarios) queda visible; DB + llave maestra = compromiso total |
| XSS / CSRF / clickjacking | CSP estricta sin `unsafe-inline`, scripts y estilos externos, `HttpOnly`, `SameSite=Strict`, token CSRF por sesión, `X-Frame-Options: DENY` (SAMEORIGIN solo en el preview de PDF de mismo origen), allowlist de MIME inline sin HTML/SVG, `nosniff` | Extensiones del navegador, contenido descargado abierto fuera del panel, errores de programación futuros |
| Malware local | Cifrado, ACL del `dataDir`, mínimo privilegio, respaldo cifrado | Acceso total si el malware corre con la cuenta del servidor: lee memoria, `master.key` y archivos descifrados |
| Administrador del servidor | Auditoría encadenada, mínimo privilegio del panel | Acceso total por definición (tiene la llave maestra y puede resetear contraseñas); la auditoría solo es evidencia si se exporta fuera del equipo |
| IDOR / acceso entre usuarios | Toda consulta filtra por `user_id`; IDs de objetos no son accesibles de otro usuario; handlers de admin no sirven contenido | Errores de implementación en el plano de datos (se revisan en `REVISION-SEGURIDAD.md`) |
| Robo de sesión / equipo con sesión abierta | TTL de sesión (12 h), revocación individual y masiva, cambio de contraseña revoca las demás sesiones, `SameSite=Strict`, bloqueo del SO | Sesión activa hasta caducar; tokens API con TTL de 90 días |
| Robo del respaldo | AES-256-GCM con scrypt(N=32768, r=8, p=1), IV por archivo, ruta relativa como AAD | Frase de paso débil permite ataque offline; el respaldo incluye `master.key`, así que la frase es la única defensa |
| Nube externa de terceros | `dataDir` por defecto fuera de carpetas sincronizadas; documentación explícita; la llave vive en el mismo `dataDir` (nunca subirla) | Copiar el `dataDir` completo a la nube entrega blobs + llave maestra al proveedor |
| Denegación de servicio (LAN) | Timeouts HTTP, límites de cuerpo (JSON 1 MiB, trozo 1 MiB), cuotas, WAL, respuestas 413/429 | No hay limitación general por IP; el servicio está pensado para LAN de confianza |
| Manipulación de blobs/filas | GCM autentica cada trozo; AAD ata uid/versión/índice/total; cadena HMAC de auditoría | Alteración detectada ⇒ archivo ilegible; no hay reparación automática. El truncamiento del **final** de la cadena de auditoría no se detecta |
| Enlaces filtrados | Caducidad opcional, límite de descargas, contraseña opcional, revocación; token aleatorio con solo `sha256` en DB | Quien tenga token (y contraseña) mientras el enlace esté vigente accede al archivo |
| Cambio de configuración sin control | Configuración en `config.json` con valores seguros por defecto; reinicio requerido | Cualquiera con escritura en `dataDir` puede alterar la configuración; las ACL son la defensa |

### 3.4 Lo que esta versión NO protege

- **E2EE.** El servidor descifra para servir; no existe cifrado de extremo a extremo.
- **Administrador o propietario del equipo.** Con `master.key` y el `dataDir` se descifra
  todo. La auditoría no impide, solo registra.
- **Malware con la cuenta del servidor.** Puede leer memoria, llaves y archivos antes de
  que se cifren o después de descifrarse.
- **Robo del equipo completo sin BitLocker/DPAPI/TPM.** La llave está en el mismo disco
  que los blobs; el cifrado en reposo no ayuda contra ese escenario.
- **Destrucción o pérdida de datos.** No hay replicación ni tolerancia a fallos; la única
  recuperación es el respaldo (cifrado) y su frase de paso.
- **Anonimato de metadatos frente a quien robó la base.** Tamaños, fechas, estructura y
  cuentas quedan visibles.
- **Disponibilidad frente a ataques de red.** No hay WAF, antiautoinundación general ni
  fail2ban interno.
- **Contenido malicioso subido por un usuario.** No hay antivirus ni sandbox de documentos;
  las previsualizaciones se sirven con `nosniff` y CSP restrictiva, pero el archivo
  descargado puede ser malicioso.

---

## 4. Criptografía

Toda la criptografía usa `node:crypto` de Node.js. No hay algoritmos propios ni
parámetros inventados. La aleatoriedad proviene de `crypto.randomBytes` (CSPRNG del
sistema operativo).

### 4.1 Jerarquía de llaves

```
Llave maestra (32 B, <dataDir>/keys/master.key, modo 0600)
   │  HKDF-SHA256
   ├── kek   ── AES-256-GCM ── envuelve DEK por versión
   ├── meta  ── AES-256-GCM ── nombres, secreto TOTP
   │           HMAC-SHA256 ── hash de nombres, códigos de recuperación
   ├── audit ── HMAC-SHA256 ── cadena de auditoría
   └── token ── HMAC-SHA256 ── tokens firmados (enlaces públicos)
```

| Subclave | Salt HKDF | Info HKDF | Uso |
|---|---|---|---|
| `kek` | `np-kek-v1` | `dek-wrap` | Envolver y desenvolver la DEK de cada versión |
| `meta` | `np-meta-v1` | `names` | Cifrar nombres y secreto TOTP; HMAC de nombres y códigos de recuperación |
| `audit` | `np-audit-v1` | `audit-chain` | HMAC de la cadena de auditoría |
| `token` | `np-token-v1` | `tokens` | Base de los tokens firmados |

Derivación: `HKDF-SHA256(ikm = llave maestra, salt, info, 32 bytes)`. Para separar además
por propósito dentro de `meta` y `token` se usa una subclave
`HMAC-SHA256(llave maestra, "np-purpose|<purpose>")`; los tokens de enlace usan el
propósito `share-access` (etiqueta `np-purpose|np-token|share-access`) y los códigos de
recuperación `np-recovery-v1`.

**Creación y verificación de la llave.** Si `master.key` no existe, se generan 32 bytes
aleatorios y se escriben con modo `0600`. Al arrancar, el servidor calcula
`HMAC-SHA256(llave maestra, "np-keycheck-v1")` y lo compara con `settings.key_check` de la
base; si no coincide, se niega a arrancar (evita mezclar una llave con una base ajena).
La llave maestra, la base de datos y los blobs deben restaurarse juntos.

### 4.2 Contraseñas de usuario

| Parámetro | Valor |
|---|---|
| Algoritmo | scrypt (`node:crypto.scryptSync`) |
| Coste CPU/memoria | `N = 32768`, `r = 8`, `p = 1` (≈ 32 MiB por cálculo), `maxmem = 128 MiB` |
| Salt | 16 bytes aleatorios por contraseña |
| Longitud derivada | 32 bytes |
| Formato almacenado | `scrypt$32768$8$1$<saltBase64>$<hashBase64>` |
| Verificación | `crypto.timingSafeEqual` |

Política (`server/util.js`): mínimo 12 caracteres, máximo 1024, al menos dos clases
(minúsculas, mayúsculas, dígitos o símbolos) y lista de contraseñas comunes rechazadas.
Para un usuario inexistente se ejecuta un hash ficticio equivalente para igualar el coste
temporal y no revelar la existencia de la cuenta por latencia. Los parámetros se leen del
valor almacenado, lo que permite endurecerlos en el futuro sin invalidar hashes viejos.

### 4.3 Sesiones y tokens de API

- Token de sesión: **32 bytes aleatorios** codificados en base64url.
- En la base de datos solo se guarda `sha256Hex(token)` como `sessions.id`: una copia de
  la base no permite reutilizar sesiones.
- Cada sesión tiene un **token CSRF** independiente (`randomToken(24)`).
- Caducidad: sesión web `sessionTtlMs` (12 h por defecto); token de API `apiTokenTtlMs`
  (90 días por defecto). `last_seen` se actualiza como máximo una vez por minuto.
- Se invalida si está revocada (`revoked_at`), caducada o si el usuario no está `active`.
- El cambio de contraseña revoca todas las demás sesiones del usuario; deshabilitar una
  cuenta revoca todas sus sesiones.

### 4.4 DEK por versión y contenido de archivos

Cada versión de cada archivo tiene su propia **DEK de 32 bytes** generada con CSPRNG.
`files.dek_wrapped` es la copia de la versión activa y `file_versions.dek_wrapped` la de
cada versión histórica. La llave se guarda como
`base64(iv(12) | tag(16) | ciphertext)` con AES-256-GCM bajo `kek` y AAD `np-dek-v1`. Al
descargar se desenvuelve la DEK de la versión solicitada y se descifra en streaming.

Formato del blob cifrado (`<dataDir>/blobs/<uid[0:2]>/<uid>/<version>.blob`): registros
concatenados de tamaño fijo para permitir lectura por rangos:

```
u32be ctLen | u32be ptLen | nonce(12) | ciphertext | tag(16)
```

- `ctLen == ptLen`, y `ctLen <= chunkSize`; el registro completo mide `36 + chunkSize`
  bytes, lo que permite calcular su posición por índice (acceso aleatorio).
- `chunkSize` por defecto: **1 MiB** (`1048576`). El último trozo puede ser menor; un
  archivo vacío se representa con un único trozo de 0 bytes.
- Cada trozo se cifra con AES-256-GCM y **AAD**
  `np-file-v1|<uid>|<version>|<índice>|<totalChunks>`. La AAD impide reordenar, duplicar,
  mezclar versiones, sustituir archivos o truncar la secuencia sin que GCM falle.
- El SHA-256 del texto plano se guarda en la base (`files.sha256`) y se recalcula al
  completar la subida para verificar integridad extremo a extremo.
- Las descargas con `Range` descifran solo los trozos afectados, sin descifrar el archivo
  completo.
- **Operación importante:** `totalChunks` se deriva de `size` y `chunkSize`. No cambie
  `chunkSize` en `config.json` si ya hay datos: los blobs existentes quedarían
  ilegibles. La rotación de tamaño de trozo es una tarea de hoja de ruta.
- **Previsualización inline:** allowlist cerrada de MIME (`image/png|jpeg|gif|webp|avif|bmp`,
  `text/plain|markdown|csv`, `application/json`, `application/pdf`, `video/mp4|webm`,
  `audio/mpeg|ogg`); **nunca** `text/html` ni `image/svg+xml`. Las respuestas llevan
  `nosniff`, `Cache-Control: no-store` y CSP `default-src 'none'; sandbox`; solo el PDF
  permite el mismo origen en iframe (`X-Frame-Options: SAMEORIGIN`,
  `frame-ancestors 'self'`) para el visor del panel. Todo lo demás se sirve como descarga
  (`Content-Disposition: attachment`).

### 4.5 Nombres de archivos y carpetas

- Cifrado con la subclave `meta`: AES-256-GCM, IV de 12 bytes aleatorio, **AAD
  `np-meta-v1`** (la AAD por defecto de `crypto.encryptMeta`; el contrato §3 se ha
  reformulado para reflejarlo). Almacenado como `base64(iv|tag|ct)` en `name_enc`.
- Unicidad determinista sin revelar el nombre: `HMAC-SHA256(meta, "name:" + nombreNFCenMinúsculas)` en hex
  (`name_hash`), usado por los índices únicos por usuario/carpeta.
- Solo se almacena el nombre cifrado; los logs y la auditoría nunca incluyen nombres.

### 4.6 TOTP (segundo factor)

- RFC 6238, HMAC-SHA-1, **6 dígitos**, periodo **30 s**, ventana de tolerancia **±1**
  (acepta el paso anterior y el siguiente).
- Secreto de **20 bytes** generado con CSPRNG y codificado en base32.
- El secreto se guarda cifrado con `meta` y AAD `np-totp-v1` (`users.totp_secret_enc`).
- **Anti-replay:** se persiste el último paso aceptado (`users.totp_last_step`) y se
  rechaza cualquier código de un paso igual o anterior. Activar 2FA exige un código
  válido; desactivarlo exige la contraseña.
- Se compara en tiempo constante y se auditan los intentos fallidos y el replay.

### 4.7 Códigos de recuperación

- 10 códigos de un solo uso, formato `XXXXX-XXXXX` (10 caracteres significativos de un
  alfabeto de 32 símbolos sin ambigüedad, **50 bits** por código; se comparan y consumen
  uno a uno).
- No se almacenan en claro: `HMAC-SHA256(subclave "np-recovery-v1", códigoNormalizado)` en
  hex dentro de `users.recovery_codes`. Se invalidan al usarse y se regeneran al volver a
  configurar 2FA.
- Se muestran una única vez al configurar 2FA y no vuelven a ser recuperables por el API.

### 4.8 Auditoría con cadena HMAC

Cada fila de `audit` se autentica con la anterior:

```
hmac = HMAC-SHA256(auditKey, prev_hmac | id | ts | user_id | action | target | detail | ip)
```

- `prev_hmac` de la primera entrada es la constante `GENESIS`; el resto usa el `hmac` de
  la fila anterior.
- `detail` se serializa como JSON canónico (claves ordenadas en todos los niveles) para
  que el HMAC sea estable. Antes de insertar y de calcular el HMAC, los campos se acotan:
  `action` 64 caracteres, `username` 64, `ip` 64, `target` 200 y `detail` 4096, para que un
  atacante no pueda inflar la auditoría con entradas gigantes (DoS de disco). El HMAC se
  calcula sobre los valores ya acotados, de modo que la verificación sigue siendo estable.
- `verify()` recorre las filas en orden ascendente, recalcula cada HMAC con el `prev_hmac`
  real de la fila anterior y devuelve `{ok, checked, brokenAt}`. Detectar una alteración,
  reordenamiento o borrado intermedio deja la cadena rota.
- **Límites del mecanismo:** un atacante que solo tenga la base no puede recalcular la
  cadena (no tiene `auditKey`), pero quien tenga `master.key` puede reescribir toda la
  cadena; además, borrar las últimas filas o vaciar la tabla deja una cadena
  formalmente válida. Por eso la auditoría se respalda y debe revisarse con
  `node server/cli.js audit-verify` o `GET /api/admin/audit/verify`.
- Nunca se guardan contraseñas, tokens, llaves ni nombres de archivo: el detalle incluye
  IDs, cuentas, motivos e importes.

### 4.9 Tokens firmados para enlaces públicos

Los enlaces compartidos usan dos mecanismos:

1. **Token del enlace:** 32 bytes aleatorios base64url; en la base solo
   `sha256Hex(token)` (`shares.token_hash`). El enlace completo es
   `<publicBaseUrl>/s/<token>`.
2. **Cookie de desbloqueo `np_share`:** token firmado con
   `base64url(json).hexHmac`, donde el cuerpo incluye `{d, exp, n}` y la firma es
   `HMAC-SHA256(subclave np-token|share-access, cuerpo)`. La verificación comprueba firma
   en tiempo constante y caducidad, y el `purpose` evita reutilizar un token de otro tipo.

La contraseña opcional del enlace se almacena con scrypt (mismos parámetros que las
contraseñas de usuario) y se verifica con comparación en tiempo constante. La descarga
respeta caducidad, contraseña, contador de descargas y revocación.

### 4.10 Respaldo cifrado (`.npbackup`)

`node server/cli.js backup --out <archivo>` produce un archivo cifrado autocontenido:

- Cabecera `NPBACKUP1\n`, longitud de salt y **salt de 16 bytes**.
- Clave del respaldo: `scrypt(frase de paso, salt, 32, N=32768, r=8, p=1)`. La frase debe
  tener al menos 12 caracteres.
- Por archivo: `u32be longitudRuta | rutaRelativa(UTF-8) | IV(12) | u64be tamaño | ciphertext | tag(16)`,
  cifrado con AES-256-GCM y **AAD = ruta relativa** (impide renombrar o intercambiar
  entradas).
- Incluye `master.key`, `config.json`, certificados y todos los blobs; excluye
  `tmp/`, `uploads/`, `logs/`, `run/`, `backups/` y los archivos WAL del SQLite. La base se
  respalda con `VACUUM INTO` (copia consistente) e ingresa como `nube.db`.
- `restore --check` descifra y verifica sin escribir. Al restaurar, `keys/` se escribe con
  modo `0600`. Las rutas se validan (sin `..`, sin absolutas) para evitar *path traversal*
  durante la restauración.

**Regla de oro:** la frase de paso se guarda por separado del archivo. Sin ella, el
respaldo es irrecuperable; con ella y el respaldo se recupera también la llave maestra.

### 4.11 Resumen de parámetros

| Elemento | Algoritmo / parámetro |
|---|---|
| Cifrado simétrico | AES-256-GCM, IV 96 bits aleatorio por operación, tag 128 bits |
| Derivación de subclaves | HKDF-SHA256, 32 bytes |
| Contraseñas | scrypt N=32768, r=8, p=1, salt 16 B, keylen 32 |
| Token de sesión | 32 B CSPRNG base64url; DB = SHA-256 hex |
| Token CSRF | 24 B CSPRNG base64url |
| DEK por versión | 32 B CSPRNG, envuelta con KEK/AES-GCM/AAD `np-dek-v1` |
| Nombre | AES-256-GCM con `meta`, AAD `np-meta-v1`; HMAC-SHA256 para unicidad |
| Contenido | AES-256-GCM por trozos de 1 MiB, AAD `np-file-v1|uid|version|index|total` |
| TOTP | RFC 6238, SHA-1, 6 dígitos, 30 s, ±1, secreto 20 B, anti-replay |
| Códigos de recuperación | 10 códigos de 10 caracteres (50 bits), HMAC-SHA256 con subclave de recuperación |
| Auditoría | HMAC-SHA256 encadenado, génesis `GENESIS` |
| Respaldo | AES-256-GCM por archivo, clave scrypt de frase de paso, AAD = ruta |
| Tokens firmados | base64url(JSON) + HMAC-SHA256, `exp` en segundos, `purpose` |

---

## 5. Autenticación y autorización

### 5.1 Inicio de sesión

`POST /api/auth/login` (cookie web) y `POST /api/auth/token` (Bearer para sync). Pasos:

1. **Límite por IP:** 20 intentos cada 15 minutos (`LOGIN_IP_LIMIT`).
2. **Límite por IP+usuario:** 10 intentos cada 15 minutos (`LOGIN_USER_LIMIT`).
3. **Usuario:** consulta parametrizada; si no existe, se ejecuta un scrypt ficticio y se
   responde igual que con contraseña incorrecta.
4. **Bloqueo:** si `locked_until` está vigente → `423 LOCKED` con `retryAfterSec`.
5. **Contraseña:** scrypt y `timingSafeEqual`; cada fallo incrementa `failed_logins`.
   Al quinto fallo la cuenta se bloquea **15 minutos**.
6. **Estado:** una cuenta deshabilitada responde igual que credenciales inválidas.
7. **Segundo factor:** si está activo, se exige `totpCode` (o un código de recuperación);
   sin código se responde `401 2FA_REQUIRED`.
8. **Éxito:** se reinician los contadores, se reinicia el límite por IP+usuario, se crea
   la sesión y se audita `login.success`.

Los mensajes de error no distinguen usuario inexistente de contraseña incorrecta. Sí hay
una diferencia detectable al alcanzar el bloqueo (`LOCKED` solo para cuentas existentes),
lo que permite enumerar usuarios con un esfuerzo limitado por los propios límites.

### 5.2 Sesiones web, tokens API y CSRF

- **Web:** cookie `np_session` con `HttpOnly`, `Secure` (salvo `NP_TLS=0`), `SameSite=Strict`,
  `Path=/` y `Max-Age` igual al TTL. El token no se expone a JavaScript.
- **API/sync:** `Authorization: Bearer <token>`, sin cookie. Indicado para procesos
  automáticos; el token se emite con `POST /api/auth/token` y es revocable.
- **CSRF:** en peticiones mutantes (`POST`, `PUT`, `PATCH`, `DELETE`) autenticadas por
  cookie, el servidor exige la cabecera `X-CSRF-Token` igual al `csrf` de la sesión,
  comparado con `timingSafeEqual`. Los endpoints públicos de enlaces (`/api/public/*`) no
  usan CSRF porque no hay sesión de usuario.
- Las sesiones se listan en `GET /api/auth/sessions` y se revocan individualmente con
  `DELETE /api/auth/sessions/:id` (solo sesiones propias).
- Cambiar la contraseña (el propio usuario o un administrador desde el panel) **revoca
  todas las sesiones** del afectado; deshabilitar la cuenta revoca todas sus sesiones.

### 5.3 2FA y recuperación

- Configuración inicial: `POST /api/auth/2fa/setup` genera secreto y 10 códigos que se
  muestran una sola vez. `POST /api/auth/2fa/enable {code}` verifica y activa.
- **Reconfiguración:** si el 2FA ya está activo, `setup` exige `{password}` como
  re-autenticación (evita que una sesión robada desactive el segundo factor en silencio) y
  la operación se audita como `2fa.setup`.
- Desactivación: `POST /api/auth/2fa/disable {password}` exige contraseña.
- Durante el login, un código TOTP válido se acepta una sola vez (anti-replay) y un
  código de recuperación se consume.
- El estado 2FA es visible en `GET /api/auth/me` (`totpEnabled`).

### 5.4 Autorización por objeto (aislamiento entre usuarios)

Reglas que aplican todos los handlers del plano de datos:

- Toda consulta sobre `files`, `folders`, `file_versions`, `uploads`, `shares` y
  `changes` filtra por `user_id` del usuario autenticado.
- Un ID de archivo o carpeta de otro usuario se trata como inexistente (`404`), no como
  prohibido, para no filtrar la existencia de objetos ajenos.
- Al mover o crear dentro de una carpeta, se verifica que la carpeta destino pertenezca
  al usuario.
- Un enlace compartido solo apunta a objetos de su propietario; el token no da acceso a
  nada más.
- El panel de administración gestiona cuentas, cuotas, estado y auditoría, pero **no**
  expone endpoints para leer archivos de otros usuarios.
- La restauración de versiones y la papelera también se filtran por propietario.

Las pruebas de esta propiedad (IDOR) forman parte de la revisión independiente
(`docs/REVISION-SEGURIDAD.md`).

### 5.5 Validación de nombres y rutas

- `validateName`: 1–255 caracteres, normalización NFC, rechaza `/ \ : * ? " < > |`,
  caracteres de control, `.` y `..`, nombres vacíos y nombres terminados en punto.
- Las rutas de disco **nunca** se construyen con nombres de usuario o de archivo: los
  blobs viven bajo un `uid` aleatorio (`[A-Za-z0-9_-]`) y un índice de versión numérico.
- Los identificadores de subida y de sesión se validan con patrones estrictos antes de
  tocar el sistema de archivos.
- Los estáticos se sirven resolviendo la ruta y comprobando que queda dentro de
  `public/` (bloqueo de *path traversal*).

### 5.6 Límites y cuotas

| Límite | Valor |
|---|---|
| Cuerpo JSON | 1 MiB |
| Trozo de subida | `chunkSize` (1 MiB por defecto) |
| Tamaño máximo por archivo | `maxUploadBytes` (0 = sin límite global) |
| Cuota por usuario | `users.quota_bytes` (0 = ilimitada); se comprueba al iniciar y completar |
| Lista de auditoría | máx. 1000 entradas por página |
| Búsqueda | máx. 200 resultados |
| Intentos de login | 20/15 min por IP; 10/15 min por IP+usuario |
| Contraseña de enlace compartido | 8–1024 caracteres |
| Intentos de desbloqueo de enlace | 10/15 min por enlace+IP |
| Sesión web | 12 h |
| Token API | 90 días |
| Retención de papelera | 30 días |
| Versiones por archivo | 20 |

Además, `readRaw` corta la lectura si el `Content-Length` declarado o el flujo real
superan el límite (defensa contra *slowloris* y cuerpos gigantes). Completar una subida
verifica el tamaño y el SHA-256 declarados.

---

## 6. Endurecimiento operativo

### 6.1 Sistema de archivos y ACL

- `dataDir` por defecto: `%LOCALAPPDATA%\NubePrivada`. **Nunca** dentro del repositorio ni
  de una carpeta sincronizada con la nube.
- El servidor debe ejecutarse con la cuenta del usuario dueño de los datos, no como
  administrador del sistema ni como servicio `SYSTEM`. `scripts/install-task.ps1` registra
  el servidor y el agente **al iniciar sesión del usuario**, con `RunLevel Limited` y sin
  privilegios elevados; ninguna de las dos tareas requiere administrador.
- Restrinja la ACL del directorio de datos al usuario y a `SYSTEM` (ajuste la ruta):

  ```powershell
  $data = Join-Path $env:LOCALAPPDATA 'NubePrivada'
  icacls $data /inheritance:r
  icacls $data /grant:r "$($env:USERNAME):(OI)(CI)F"
  icacls $data /grant:r "SYSTEM:(OI)(CI)F"
  icacls "$data\keys" /inheritance:r
  icacls "$data\keys" /grant:r "$($env:USERNAME):(OI)(CI)F"
  ```

- `keys/master.key` se crea con modo `0600`; en Windows la ACL anterior es la protección
  efectiva.
- El directorio `uploads/` contiene **trozos en claro** mientras una subida está en curso:
  se cifran y se borran al completar; los caducados se limpian en la tarea periódica
  (cada 10 minutos). Mantenga la ACL y no haga respaldos de `uploads/`.
- El proceso escribe el PID en `<dataDir>/run/server.pid`; no contiene secretos.

### 6.2 Red y firewall

- Escucha en `0.0.0.0:8443` por defecto con TLS. Abra solo el puerto en el perfil de red
  privada (`scripts/setup.ps1` crea la regla con `-Profile Private`) y limite el origen a la
  LAN:

  ```powershell
  New-NetFirewallRule -DisplayName 'Nube Privada HTTPS' -Direction Inbound `
    -Protocol TCP -LocalPort 8443 -Action Allow -Profile Private
  ```

- **No** reenvíe el puerto en el router ni lo exponga a Internet. Para acceso remoto use
  una VPN (WireGuard, Tailscale) y mantenga el TLS del servidor.
- **Resistencia a conexiones lentas:** `server.requestTimeout = 300 s`,
  `headersTimeout = 60 s`, `keepAliveTimeout = 65 s` y `maxConnections = 512`. Las peticiones
  con URLs o cuerpos malformados terminan con `400`/`413`, sin dejar sockets abiertos.
- En pruebas locales, `NP_TLS=0` desactiva TLS y la cookie pierde `Secure`; úselo solo en
  `127.0.0.1`.
- Detrás de un proxy inverso, limite el acceso y no confíe en la cabecera
  `X-Forwarded-For` (la versión 1.0.0 no la interpreta; ver limitaciones).

### 6.3 Certificado y confianza TLS

- Genere el certificado con `scripts/make-cert.ps1` (autofirmado para el nombre/IP del
  equipo) y guárdelo en `<dataDir>/certs/` como PFX (con contraseña en
  `server.pfx.pass`) o como PEM (`server.crt` + `server.key`).
- El servidor exige TLS 1.2 como mínimo y `honorCipherOrder`.
- Instale el certificado en el almacén de confianza de los equipos cliente para evitar
  advertencias:

  ```powershell
  Import-Certificate -FilePath .\nube-privada.cer -CertStoreLocation Cert:\CurrentUser\Root
  ```

  (En equipos compartidos, use `Cert:\LocalMachine\Root` con permisos de administrador.)
- El agente de sincronización exige verificación de certificado y usa el almacén del
  sistema; no use `--insecure` en producción.
- Renueve el certificado antes de la caducidad: detenga el servicio, sustituya PFX/PEM,
  reinstale la confianza y arranque de nuevo.

### 6.4 Configuración segura por defecto

| Ajuste | Valor por defecto | Recomendación |
|---|---|---|
| `tls.enabled` | `true` | No desactivar fuera de pruebas locales |
| `host` | `0.0.0.0` | `127.0.0.1` si no se usa desde otros equipos |
| `registrationEnabled` | `false` | Dejarlo desactivado; crear usuarios desde el panel admin |
| Administradores | ninguno al instalar | Crear uno con `node server/cli.js create-user --admin` |
| `defaultQuotaBytes` | `0` (ilimitado) | Fijar una cuota razonable |
| `maxUploadBytes` | `0` (ilimitado) | Limitar si el disco es compartido |
| `trashRetentionDays` | `30` | Ajustar según el respaldo disponible |
| `versionRetention` | `20` | Suficiente para historial; ocupa espacio |
| `trustProxy` | `false` | Mantener salvo proxy inverso validado |
| `logLevel` | `info` | `warn` en producción estable si el disco es limitado |

La configuración vive en `<dataDir>/config.json`. Cualquiera con escritura en el
`dataDir` puede modificarla; de ahí la importancia de las ACL. Los cambios requieren
reiniciar el servicio (salvo variables de entorno de arranque).

### 6.5 Copias de seguridad cifradas

1. Genere el respaldo con el servidor detenido o en reposo:

   ```powershell
   node server/cli.js backup --out D:\Respaldos\nube-2026-01-31.npbackup
   ```

2. Introduzca una frase de paso larga (mínimo 12 caracteres; se recomiendan 5 o más
   palabras aleatorias). Se deriva con scrypt y no se guarda en ningún lado.
3. Verifique el archivo sin restaurar:

   ```powershell
   node server/cli.js restore --in D:\Respaldos\nube-2026-01-31.npbackup --check
   ```

4. Mantenga **dos copias**: una en el equipo (otro disco) y una **fuera del equipo**
   (medio extraíble cifrado o almacenamiento en la nube con cifrado propio). El respaldo
   ya está cifrado, pero su frase de paso debe guardarse aparte.
5. Pruebe la restauración completa al menos una vez: cree un `dataDir` temporal y
   ejecute `restore --in ... --data-dir <temporal>`; luego `node server/cli.js audit-verify`
   y arranque con `NP_DATA_DIR` apuntando a ese directorio en un puerto de prueba.
6. Sin la frase de paso no hay recuperación posible: no existe puerta trasera.

### 6.6 Rotación de secretos

| Secreto | Procedimiento |
|---|---|
| **Contraseña de usuario** | `POST /api/auth/password` (revoca las demás sesiones) o `node server/cli.js reset-password --username <u>` desde el servidor |
| **Sesiones** | `DELETE /api/auth/sessions/:id`, cambio de contraseña, o deshabilitar la cuenta desde admin |
| **Token API** | Revocar la sesión correspondiente en `GET /api/auth/sessions`; el agente vuelve a autenticarse |
| **Enlaces compartidos** | `DELETE /api/shares/:id`; si se sospecha filtración, revoque y cree uno nuevo |
| **Certificado TLS** | Detener el servicio, regenerar con `scripts/make-cert.ps1`, reinstalar la confianza, arrancar. Si el certificado estaba comprometido, revóquelo también en los clientes que lo aceptaron |
| **Frase de paso del respaldo** | Genere un respaldo nuevo con frase nueva; destruya los antiguos cuando caduque la política de retención |
| **Llave maestra** | **No hay rotación en caliente en v1.0.0.** Si se sospecha compromiso, trátela como quemada: aísle el equipo, no confíe en los blobs cifrados, cree una instancia nueva con un `dataDir` nuevo (genera llave nueva), vuelva a crear usuarios y vuelva a subir los datos desde una copia confiable del lado del cliente. Destruya el `dataDir` y los respaldos antiguos cuando ya no los necesite. La rotación automática está en la hoja de ruta |

### 6.7 Actualizaciones

- No hay dependencias npm: actualizar es sustituir los archivos de `server/`, `public/`,
  `sync/` y `scripts/` por la versión nueva, previo respaldo cifrado.
- No modifique el esquema a mano. `server/db.js` versiona el esquema en
  `settings.schema_version`; una actualización futura puede requerir migración.
- Mantenga Node.js actualizado (parches de seguridad de TLS/crypto) y aplique las
  actualizaciones de Windows.
- Tras actualizar, ejecute `node --test "tests/*.test.js"` en un directorio de datos temporal y
  realice una descarga de prueba antes de dar el servicio por bueno.

### 6.8 Monitoreo y auditoría

- Revise a diario la cadena de auditoría (automatizable con `scripts/healthcheck.ps1` o
  una tarea programada):

  ```powershell
  node server/cli.js audit-verify
  ```

  Exit code `0` = cadena íntegra; `2` = cadena rota (investigue de inmediato).
- Consulte `GET /api/admin/audit` y `GET /api/admin/stats` (usuarios, archivos, cuota,
  espacio libre, uptime).
- Vigile en `<dataDir>/logs/app.log` (JSON por línea):
  - ráfagas de `login.fail` y `login.locked` (fuerza bruta);
  - `UNAUTHORIZED`/`FORBIDDEN` repetidos desde una IP;
  - errores `INTERNAL` y excepciones no controladas;
  - fallos de limpieza o de escritura en disco;
  - reinicios inesperados y avisos de TLS.
- Vigile el espacio libre: la cuota de usuario no es una cuota de disco; el disco lleno
  corrompe subidas en curso y detiene los respaldos.
- Exporte periódicamente el último HMAC de auditoría (o el listado) a un destino externo
  para detectar también el truncamiento del final de la cadena.

### 6.9 Qué se registra y qué no

- **Logs de aplicación:** método, ruta, estado, duración, IP y `user_id`. No incluyen
  contraseñas, tokens, cookies, llaves ni nombres de archivo. Los **tokens de enlaces
  públicos se redactan** antes de registrar (`/api/public/shares/<token>` se escribe como
  `/api/public/shares/:token`). Los errores internos incluyen mensaje y pila, sin contenido
  de archivos. `app.log` rota a 5 MiB (una generación `app.log.1`).
- **Auditoría:** eventos de autenticación, sesiones, contraseñas, 2FA, administración y
  operaciones sobre archivos y enlaces, con ID de objeto (no nombre), cuenta, IP y motivo.
  Los campos se acotan (acción/usuario/IP 64, objetivo 200, detalle 4096) para que no se
  pueda inflar la tabla; la tabla no tiene retención automática (ver limitaciones).
- Los identificadores numéricos y los `uid` aleatorios son datos internos, no secretos.

---

## 7. Respuesta a incidentes

### 7.1 Procedimiento general

1. **Detectar y confirmar.** Revise los indicios: cadena de auditoría rota, ráfagas de
   `login.fail`, sesiones desconocidas, archivos que no reconoce, el servicio no arranca,
   advertencias de Windows Defender.
2. **Preservar evidencia.** Detenga el servidor (`scripts/stop.ps1` o Ctrl+C). **No**
   borre `dataDir`, logs ni respaldos. Copie el `dataDir` íntegro a un medio aparte
   (incluya `nube.db`, `-wal`, `-shm` y `logs/`).
3. **Contener.** Desconecte el equipo de la red, desactive el reenvío de puertos, cambie
   la contraseña de Windows, revoque certificados si aplica.
4. **Evaluar el alcance.** `node server/cli.js audit-verify`; revise `GET /api/admin/audit`;
   compare el listado de sesiones y la configuración con lo esperado.
5. **Erradicar.** Elimine malware, aplique parches, corrija la causa raíz (configuración
   insegura, contraseña débil, puerto expuesto, ACL incorrecta).
6. **Recuperar.** Restaure desde un respaldo **anterior** al incidente en un `dataDir`
   nuevo; verifique la cadena de auditoría restaurada y las cuentas; fuerce el cambio de
   contraseñas y la revocación de sesiones/enlaces.
7. **Rotar.** Si hubo acceso al `dataDir` con la llave maestra, considere la llave
   comprometida y siga el procedimiento de rotación de llave maestra (instancia nueva).
8. **Documentar.** Registre el incidente, los hallazgos y las acciones; ajuste controles y
   la hoja de ruta.

### 7.2 Escenarios concretos

| Indicio | Acción inmediata |
|---|---|
| Cadena de auditoría rota | Detener el servicio, copiar el `dataDir`, investigar acceso al equipo; restaurar desde respaldo previo y revisar el último HMAC exportado |
| Actividad de login anómala | Bloquear la cuenta/IP en el firewall, revocar sesiones, cambiar contraseñas, revisar 2FA; el bloqueo automático es temporal (15 min), la acción manual es definitiva |
| Sesión o token filtrado | `DELETE /api/auth/sessions/:id`, cambiar la contraseña (revoca las demás), revisar descargas en auditoría |
| Enlace compartido expuesto | `DELETE /api/shares/:id`; evaluar el archivo compartido como comprometido |
| Equipo o disco robado | Cambiar contraseñas de Windows y del servicio desde otro equipo, revocar el certificado, asumir el `dataDir` como comprometido (llave maestra incluida) y reconstruir |
| Respaldo filtrado | Cambiar la frase de paso generando uno nuevo, destruir el antiguo, revisar si el archivo era accesible |
| Malware en el equipo | Aislar, limpiar/reinstalar, restaurar el servicio desde respaldo verificado y regenerar llaves |
| Blobs corruptos o manipulados | GCM fallará al descargar; restaurar la versión desde respaldo; revisar integridad de la cadena |

---

## 8. Limitaciones conocidas de la versión 1.0.0

1. **No hay E2EE:** el servidor ve el contenido y custodia la llave maestra.
2. **Llave maestra en el mismo equipo** que los datos: el robo del equipo completo
   permite descifrar. No se usa DPAPI/TPM ni almacenamiento de hardware.
3. **No hay rotación de llave maestra** en caliente; el procedimiento es manual y
   destructivo (instancia nueva).
4. **Trozos de subida en claro** en `uploads/` mientras la subida está en curso; se
   eliminan al completar o al caducar, pero un atacante con acceso al disco en esa
   ventana puede leerlos.
5. **Sin protección de memoria:** el texto plano pasa por buffers y puede terminar en el
   archivo de paginación de Windows; se recomienda BitLocker en el volumen del sistema.
6. **Auditoría sin anclaje externo:** detecta alteraciones intermedias, no el truncamiento
   del final ni el borrado completo.
7. **Límites parciales:** hay límites en el login y en el desbloqueo de enlaces
   (10/15 min por enlace+IP), pero no hay limitación general por IP ni en el registro
   público si se habilita, ni antiautoinundación; el servicio es para LAN de confianza.
8. **`trustProxy` no se aplica:** detrás de un proxy inverso, todos los clientes parecen
   tener la IP del proxy (afecta límites por IP y logs).
9. **Enumeración de usuarios posible** al alcanzar el bloqueo (`423`), con coste limitado
   por los límites de intentos.
10. **HSTS no está activado** (certificado autofirmado, acceso por IP/nombre local); no se
    envía `Strict-Transport-Security`.
11. **Sin antivirus ni sandbox de documentos:** un archivo subido puede ser malicioso.
12. **`chunkSize` no es versionado:** cambiarlo con datos existentes inutiliza los blobs.
13. **Auditoría sin retención automática:** `app.log` rota a 5 MiB, pero la tabla `audit`
    no se purga automáticamente (riesgo residual aceptado para no destruir evidencia).
14. **Tokens API de 90 días** por defecto: comodidad del sync frente a ventana de robo;
    revocables, pero de vida larga.
15. **La cuota no cuenta versiones históricas ni papelera:** `used_bytes` refleja solo la
    versión activa; con 20 versiones y 30 días de papelera un usuario puede ocupar en disco
    varias veces su cuota (riesgo residual aceptado; vigile el espacio libre).
16. **La cadena de auditoría no autentica la columna `username`** (sí `user_id`, acción,
    objetivo, detalle e IP); alterar el nombre mostrado en la base no rompe la cadena
    (riesgo residual aceptado por compatibilidad con el formato del contrato).
17. **El agente de sync acepta `http://` solo si el operador lo configura explícitamente**
    (el valor por defecto es HTTPS con validación); está documentado como uso de pruebas y
    en una próxima versión se añadirá un aviso visible.
18. **Un solo nodo:** sin replicación, *quorum* ni tolerancia a fallos.

---

## 9. Hoja de ruta de seguridad

- **E2EE opcional por carpeta**: cifrado en el cliente con la frase del usuario; el
  servidor almacena y sincroniza sin poder descifrar (sincronización y compartición
  requieren diseño adicional de llaves).
- **Protección de la llave maestra con DPAPI (Windows) o CNG/TPM**, separándola del disco.
- **Rotación de llave maestra** en línea: re-envoltura de DEKs, re-cifrado de metadatos y
  re-anclaje de la cadena de auditoría.
- **Anclaje externo de auditoría** (exportación periódica firmada, WORM o correo) para
  detectar truncamientos.
- **Limitación general por IP y en descargas**, con contadores persistentes y
  antiautoinundación.
- **Soporte de proxy inverso** con `trustProxy` y lista blanca de proxies.
- **WebAuthn/passkeys** como segundo factor resistente a phishing.
- **Antivirus/escaneo de subidas** (integración con Windows Defender) y previsualización
  aislada.
- **HSTS y HTTPS estricto** cuando se use un dominio con certificado de CA.
- **Rotación de logs** (ya existe para `app.log` y `sync.log`) y retención configurable
  para la auditoría.
- **BitLocker/documentación de cifrado del disco** como requisito de despliegue.
- **Cuotas de disco reales** y alertas de espacio.
- **Sesiones ligadas a dispositivo** (huella de UA/IP opcional) y TTL más corto para API.
- **Registro de accesos a blobs** para detección de anomalías.

---

## 10. Anexo: lista de verificación de despliegue

- [ ] `dataDir` fuera del repositorio y de carpetas sincronizadas con la nube.
- [ ] ACL del `dataDir` y de `keys/` restringida al usuario que ejecuta el servidor (y
  `SYSTEM` solo si se usan herramientas del sistema para respaldos).
- [ ] Tareas programadas instaladas al iniciar sesión del usuario, con `RunLevel Limited`
  (`scripts/install-task.ps1`).
- [ ] Certificado TLS emitido y confiado por los clientes; TLS activo.
- [ ] Firewall: solo el puerto de la nube, perfil privado, sin reenvío en el router.
- [ ] Usuario administrador creado con contraseña fuerte; registro público desactivado.
- [ ] Cuotas y `maxUploadBytes` configurados según la capacidad real del disco.
- [ ] 2FA activado al menos para el administrador; códigos de recuperación guardados
  fuera del equipo.
- [ ] Respaldo cifrado programado, con frase de paso guardada aparte y restauración
  probada.
- [ ] BitLocker (o cifrado de disco equivalente) activo en el volumen del sistema.
- [ ] `node --test "tests/*.test.js"` en verde en un `dataDir` temporal.
- [ ] `node server/cli.js audit-verify` en verde tras la instalación y comprobado
  periódicamente.
- [ ] Revisión de `docs/REVISION-SEGURIDAD.md` sin hallazgos CRÍTICOS/ALTOS abiertos.
