# Revisión de seguridad independiente — Nube Privada v1.0.0

Revisión realizada sobre la implementación integrada de `server/`, `public/`, `sync/` y
`scripts/`. No se modificó código: los hallazgos se reportan aquí y las correcciones las
aplica el responsable del proyecto. Este informe se actualiza a medida que las
correcciones se verifican.

- **Alcance:** código completo de la versión 1.0.0, documentación asociada
  (`docs/CONTRATO.md`, `docs/API.md`) y verificación en ejecución con la aplicación real.
- **Método:** revisión estática guiada por amenazas, búsqueda de patrones peligrosos,
  auditoría de flujos de autenticación/criptografía, y pruebas de concepto ejecutadas
  contra `createApp()` con base de datos y `dataDir` temporales (nunca contra la instancia
  real ni el puerto 8443).
- **Suite de pruebas de referencia:** `node --test "tests/*.test.js"` → **89/89 en verde**
  (crypto, data, auth, e2e, sync, web, con pruebas de regresión nuevas), ejecutada durante
  esta revisión.
- **Resultado:** **0 CRÍTICOS, 1 ALTO, 8 MEDIOS, 14 BAJOS**. Corregidos y verificados:
  F-01 (ALTO), F-02, F-03, F-04, F-05, F-07, F-08 y F-09 (MEDIOS), F-11, F-12 y F-15
  (BAJOS); F-06 se resolvió enmendando el contrato. Parcialmente resueltos: F-18 (rotación
  de log) y F-23 (preview PDF). Tres BAJOS se aceptan como riesgo residual (F-10, F-14,
  F-16) y los seis restantes quedan abiertos con su remediación documentada.

---

## 1. Resumen de hallazgos

| ID | Severidad | Título | Estado |
|---|---|---|---|
| F-01 | **ALTO** | DoS no autenticado: percent-encoding inválido en la URL cuelga la petición | **Corregido y verificado** |
| F-02 | MEDIO | Tokens de enlaces públicos en claro en `app.log` | **Corregido y verificado** |
| F-03 | MEDIO | Fuerza bruta de contraseñas de enlaces públicos; contraseña sin longitud mínima | **Corregido y verificado** |
| F-04 | MEDIO | El restablecimiento de contraseña por el panel admin no revoca sesiones | **Corregido y verificado** |
| F-05 | MEDIO | 2FA se desactiva sin contraseña vía `POST /api/auth/2fa/setup` y sin auditoría | **Corregido y verificado** |
| F-06 | MEDIO | AAD de nombres de archivo no conforme al contrato (`np-meta-v1` en vez de `np-name-v1`) | **Resuelto: contrato enmendado a `np-meta-v1`** |
| F-07 | MEDIO | La tarea programada del servidor se ejecuta como `SYSTEM` | **Corregido y verificado** |
| F-08 | MEDIO | Regla de firewall creada con `-Profile Any` | **Corregido y verificado** |
| F-09 | MEDIO | `username` sin límite en auditoría de login fallido (hasta 1 MiB por registro) | **Corregido y verificado** |
| F-10 | BAJO | La cadena de auditoría no autentica la columna `username` | Aceptado (residual) |
| F-11 | BAJO | `DELETE /api/trash/:kind/:id` permite purgar archivos activos (omite la papelera) | **Corregido y verificado** |
| F-12 | BAJO | Descargas y previsualizaciones sin `Cache-Control: no-store` | **Corregido y verificado** |
| F-13 | BAJO | Sin limitación general de peticiones; `/api/auth/register` sin límite si se habilita | Abierto |
| F-14 | BAJO | La cuota no contabiliza versiones históricas ni papelera | Aceptado (residual) |
| F-15 | BAJO | Códigos de recuperación de 8 caracteres (contrato: 10) | **Corregido y verificado** |
| F-16 | BAJO | Agente de sync: permite `http://` sin aviso, descarga sin tope y nombres especiales de Windows | Aceptado parcialmente (residual) |
| F-17 | BAJO | `healthcheck.ps1` acepta cualquier certificado en su chequeo local | Abierto (documentado, riesgo bajo) |
| F-18 | BAJO | Sin rotación/retención de `app.log` ni de la tabla `audit` | Parcial: rotación de log; retención aceptada |
| F-19 | BAJO | `trustProxy` no implementado: tras un proxy, los límites por IP colapsan | Abierto (documentado) |
| F-20 | BAJO | Sin HSTS y sin prefijo `__Host-` en la cookie de sesión | Abierto (documentado) |
| F-21 | BAJO | `make-cert.ps1`/`setup.ps1` no restringen la ACL de `dataDir` ni de `keys/` | Abierto (documentado) |
| F-22 | BAJO | `uncaughtException` registra y continúa el proceso (estado indefinido) | Abierto |
| F-23 | BAJO | Observaciones funcionales: preview PDF y QR de 2FA | Parcial: preview corregido; QR pendiente (funcional) |

---

## 2. Hallazgos detallados

### F-01 · ALTO · DoS no autenticado con URLs mal formadas — CORREGIDO Y VERIFICADO

- **Archivos originales:** `server/app.js:84` (`decodeURIComponent` dentro de
  `matchRoute`), `server/app.js:225` (`matchRoute` invocado fuera del `try`), `server/index.js:81`
  (`server.requestTimeout = 0`).
- **Descripción:** un segmento de ruta con percent-encoding malformado (p. ej. `%`, `%ZZ`,
  `%E0%A4%A`) hacía que `decodeURIComponent` lanzara `URIError`. Como `matchRoute` se
  ejecutaba antes del bloque `try`, la promesa de la función manejadora se rechazaba sin
  responder: el cliente quedaba colgado y el socket permanecía abierto. Con
  `requestTimeout = 0`, Node no cerraba el socket nunca, de modo que un atacante sin
  credenciales en la LAN podía repetir peticiones y agotar descriptores/memoria. El agravante
  es que los manejadores `uncaughtException`/`unhandledRejection` de `index.js` solo
  registran, por lo que el proceso sobrevive acumulando promesas rechazadas. Vector
  relacionado: `requestTimeout = 0` también permitía mantener un POST con cuerpo lento
  indefinidamente (solo `headersTimeout` estaba limitado).
- **Prueba de concepto (ejecutada):**
  `GET /api/files/%` contra la app real en un puerto efímero → `UNHANDLED_REJECTION:
  URIError - URI malformed`, sin respuesta HTTP; el cliente agotó el tiempo de espera.
- **Remediación aplicada:** `decodeURIComponent` envuelto en `try/catch` que lanza
  `ApiError('BAD_REQUEST','URL invalida',400)`; la llamada a `matchRoute` se movió dentro
  de un `try` con respuesta de error; `requestTimeout = 300_000`, `headersTimeout = 60_000`,
  `maxConnections = 512`.
- **Verificación:** repetida la PoC → `HTTP 400` con `{"error":{"code":"BAD_REQUEST"}}`,
  sin `unhandledRejection` y sin conexión colgada. Líneas actuales:
  `server/app.js:84-89`, `server/app.js:237-243`, `server/index.js:81-86`.

### F-02 · MEDIO · Tokens de enlaces públicos en claro en el log — CORREGIDO Y VERIFICADO

- **Archivo original:** `server/app.js` (registro `path: pathname` en `log.info`/`log.warn`/`log.error`).
- **Descripción:** las rutas públicas `/api/public/shares/<token>` incluyen el token del
  enlace, que es una capacidad de acceso (si el enlace no tiene contraseña, basta el
  token). Cada petición escribía el token completo en `<dataDir>/logs/app.log`,
  contradiciendo la regla 5 de `docs/CONTRATO.md` §7 y mi propia afirmación de que los
  logs no contienen tokens.
- **Prueba de concepto:** 25 intentos de desbloqueo de un enlace real; el log mostraba la
  ruta con el token literal.
- **Remediación aplicada:** `redactPath()` sustituye el token por `:token` en
  `/api/public/shares/…` y `/s/…` antes de registrar; se aplica a los tres niveles de log.
- **Verificación:** repetida la PoC → `TOKEN en app.log: false`; el log muestra
  `/api/public/shares/:token/unlock`. Líneas actuales: `server/app.js:178-182,
  302-315`.

### F-03 · MEDIO · Fuerza bruta de contraseñas de enlaces públicos — CORREGIDO Y VERIFICADO

- **Archivos:** `server/shares.js:99-106` (creación del enlace), `server/shares.js:205-233`
  (`publicUnlock`).
- **Descripción original:** `POST /api/public/shares/:token/unlock` no aplicaba ningún
  límite de intentos ni bloqueo, y `POST /api/shares` aceptaba contraseñas de enlace de 1
  carácter (solo rechazaba > 1024). Cualquiera con la URL podía probar contraseñas en línea
  sin fricción; el coste scrypt (~32 MiB, decenas de ms por intento) limitaba el ritmo pero
  también permitía abuso de CPU/memoria con peticiones concurrentes.
- **Prueba de concepto (ejecutada antes del fix):** enlace creado con contraseña `"a"`
  (aceptado, 201); 25 intentos fallidos consecutivos → todos `401`, ninguno `429`.
- **Remediación aplicada:** contraseña de enlace con mínimo de 8 caracteres
  (`shares.js:103-105`); limitador `ratelimit.hit(\`share-unlock:${share.id}:${ip}\`, 10,
  15 min)` en `publicUnlock` que responde `429 RATE_LIMITED` al superar el umbral
  (`shares.js:210-218`).
- **Verificación:** contraseña `"a"` → `400 "al menos 8 caracteres"`; contraseña válida →
  `201`; 15 intentos fallidos → 10×`401` y luego `429` con `retryAfterSec` en el JSON
  (comprobado); el contador se reinicia tras un desbloqueo correcto (6 fallos posteriores
  vuelven a dar `401`, sin `429`).

### F-04 · MEDIO · Reset de contraseña por admin sin revocar sesiones — CORREGIDO Y VERIFICADO

- **Archivo:** `server/admin.js:193-215`.
- **Descripción original:** `PATCH /api/admin/users/:id` con `{password}` cambiaba
  `pw_hash` pero solo revocaba sesiones cuando el cambio era `status:'disabled'`. Una
  sesión robada (cookie) o un token Bearer del usuario seguían siendo válidos hasta 12 h /
  90 días respectivamente. En respuesta a un incidente, el administrador que restablecía la
  contraseña creía haber expulsado al atacante y no era así. El CLI `reset-password` sí
  revoca; el panel no.
- **Prueba de concepto (ejecutada antes del fix):** usuario `beto` con sesión activa; un
  administrador cambia su contraseña por API (200); `GET /api/auth/me` con la cookie
  antigua de `beto` → **200** (sesión aún válida).
- **Remediación aplicada:** si se cambia `password`, se revocan todas las sesiones del
  usuario; si el administrador se cambia la suya propia, se conserva solo la sesión actual
  (`revokeUserSessionsExcept`, `admin.js:207-215`), y se refleja en la auditoría
  (`sessionsRevoked: true`).
- **Verificación:** PATCH con nueva contraseña → `200`; cookie antigua de `beto` →
  `401`; login con la nueva contraseña → `200`.

### F-05 · MEDIO · 2FA se desactiva sin contraseña vía `/api/auth/2fa/setup` — CORREGIDO Y VERIFICADO

- **Archivo:** `server/auth.js:552-583`.
- **Descripción original:** `POST /api/auth/2fa/setup` sobrescribía el secreto y ejecutaba
  `totp_enabled = 0` sin pedir contraseña ni código TOTP, y sin registrar auditoría. Quien
  robara una sesión (o explotara cualquier XSS futuro) podía desactivar el segundo factor
  en silencio, al contrario de `POST /api/auth/2fa/disable`, que sí exige contraseña y
  audita. Facilitaba la persistencia tras el robo de una sesión.
- **Remediación aplicada:** si el 2FA ya está activo (`totp_enabled = 1`), `setup` exige
  `{password}` y la verifica con scrypt antes de regenerar el secreto
  (`auth.js:552-560`); toda reconfiguración se audita como `2fa.setup` con
  `detail.replacedEnabled` (`auth.js:566-573`). La configuración inicial (2FA desactivado)
  sigue sin exigir contraseña, que es el flujo legítimo.
- **Verificación:** activar 2FA → `204`; `setup` sin contraseña → `401`; con contraseña
  incorrecta → `401`; con la contraseña correcta → `200` y `totp_enabled = 0` (pendiente de
  confirmar el nuevo código); la tabla `audit` registra `2fa.setup` con el detalle.

### F-06 · MEDIO · AAD de nombres no conforme al contrato — RESUELTO POR DECISIÓN DE DISEÑO

- **Archivos:** `server/files.js:21` (descifrado), `:352`, `:395`, `:485`, `:743`
  (cifrado), `server/crypto.js:85-93` (AAD por defecto `np-meta-v1`).
- **Descripción:** el contrato §3 especificaba para nombres de archivo/carpeta AAD
  `np-name-v1`, pero la implementación llama a `crypto.encryptMeta(name)` sin AAD y usa la
  por defecto `np-meta-v1`. Verificado con una PoC: el nombre guardado se descifra con la
  AAD por defecto y falla con `np-name-v1`.
- **Resolución (decisión del responsable del proyecto):** se mantiene el código (sin
  migración) y se enmienda `docs/CONTRATO.md` §3 para que los nombres usen la subclave
  `meta` con AAD `np-meta-v1`. `docs/SEGURIDAD.md` §4.5 y la tabla de parámetros ya se
  actualizaron a `np-meta-v1`. El impacto de seguridad del cambio de AAD es bajo: nombres
  y secreto TOTP siguen usando AAD distinta (`np-meta-v1` vs `np-totp-v1`) y la integridad
  de los blobs de contenido tiene su propia AAD por trozo.
- **Riesgo residual aceptado:** con escritura directa en la base se pueden intercambiar
  blobs de nombre entre campos de nombre del mismo usuario (integridad de metadatos); no
  afecta a confidencialidad.

### F-07 · MEDIO · La tarea programada del servidor se ejecuta como `SYSTEM` — CORREGIDO Y VERIFICADO

- **Archivo original:** `scripts/install-task.ps1:60-78` (principal `SYSTEM`, `LogonType
  ServiceAccount`, `RunLevel Highest`).
- **Descripción original:** se contradecía el principio de mínimo privilegio y la
  recomendación de `docs/SEGURIDAD.md` §6.1 ("ejecutar con la cuenta del usuario, no como
  `SYSTEM`"). Además `make-cert.ps1` restringe `server.pfx.pass` solo al usuario actual y
  `setup.ps1` no concedía ACL a `SYSTEM`: el servidor lanzado por la tarea podía no poder
  leer la frase de paso del PFX y dejaba los archivos nuevos con propietario `SYSTEM`.
- **Remediación aplicada:** ambas tareas (servidor y agente) se registran **al iniciar
  sesión del usuario actual**, con `LogonType Interactive` y `RunLevel Limited`, sin
  privilegios elevados ni cuenta `SYSTEM` (`install-task.ps1:63-110`); ya no requieren
  administrador. `docs/DESPLIEGUE.md` se actualizó en consecuencia.
- **Verificación:** revisión del script y del `DESPLIEGUE.md`; el parser de PowerShell 5.1
  sigue validando todos los `.ps1` en `tests/sync.test.js` (suite 89/89).

### F-08 · MEDIO · Regla de firewall con `-Profile Any` — CORREGIDO Y VERIFICADO

- **Archivo:** `scripts/setup.ps1:148-168`.
- **Descripción original:** el puerto del servidor se abría en todos los perfiles de red,
  incluido **Público**; en una Wi-Fi no confiable aumentaba la superficie de ataque.
- **Remediación aplicada:** la regla se crea con `-Profile Private`
  (`$firewallProfile = 'Private'`, `setup.ps1:153,161,168`), y el script avisa de que la red
  debe estar marcada como Privada para que otros equipos accedan.
- **Verificación:** revisión del script; `docs/DESPLIEGUE.md` actualizado por sincronización
  y `docs/SEGURIDAD.md` §6.2 coherente con la implementación.

### F-09 · MEDIO · `username` sin límite en la auditoría de login fallido — CORREGIDO Y VERIFICADO

- **Archivos:** `server/auth.js:320` (login acota el nombre a 64 caracteres antes de usarlo
  y auditarlo), `server/audit.js:71-81` (cotas de `action` 64, `username` 64, `ip` 64,
  `target` 200 y `detail` 4096 antes de insertar y de calcular el HMAC).
- **Descripción original:** el cuerpo JSON admite 1 MiB; un atacante no autenticado podía
  enviar usuarios inexistentes de ~200 KiB y cada intento dejaba un registro `login.fail`
  con ese `username` en la tabla `audit`, sin retención ni límite de tamaño. Además del
  crecimiento anómalo de la base (agotamiento de disco), el valor se replicaba en el panel
  de administración y en exportaciones de auditoría.
- **Prueba de concepto original:** login con `username` de 200 000 caracteres →
  `length(username)` del registro de auditoría = **204 800**.
- **Remediación aplicada:** truncado a 64 caracteres en el login y cotas defensivas en
  `audit.log` (también para `action`, `target`, `detail` e `ip`); el HMAC se calcula sobre
  los valores ya acotados, por lo que la cadena sigue siendo consistente.
- **Verificación:** login con `username` de 200 KB → `401`; el registro `login.fail` de
  auditoría guarda un `username` de **64** caracteres. Durante la verificación se detectó
  una regresión transitoria en la primera versión del truncado (fallaba con `detail = null`
  en `2fa.enable`); el responsable la corrigió y se re-verificó el flujo de 2FA completo.

### F-10 · BAJO · La cadena de auditoría no autentica `username` — ACEPTADO (RESIDUAL)

- **Archivo:** `server/audit.js:29-41` (`hmacFor` incluye `prev_hmac`, `id`, `ts`,
  `user_id`, `action`, `target`, `detail`, `ip`; no la columna `username`).
- **Descripción:** el payload coincide con `docs/CONTRATO.md` §3, pero la consecuencia es
  que alterar `audit.username` directamente en la base **no rompe la cadena** (PoC:
  `UPDATE audit SET username='intruso'` → `verify()` sigue `{ok:true}`). En registros de
  usuario inexistente (`user_id = NULL`) el username es la única atribución. No permite
  elevar privilegios, pero debilita la evidencia.
- **Decisión:** riesgo residual **aceptado** por compatibilidad con el formato de cadena
  definido en el contrato; la mitigación es el respaldo periódico y la verificación de la
  cadena. Se recomienda incluir `username` en el HMAC en una futura versión mayor.

### F-11 · BAJO · Purga de archivos activos por la ruta de papelera — CORREGIDO Y VERIFICADO

- **Archivo:** `server/files.js:982-1010`.
- **Descripción original:** `DELETE /api/trash/file/<id>` sobre un archivo **activo** lo
  eliminaba definitivamente sin pasar por la papelera (el endpoint de restauración sí exige
  `state = 'deleted'`). Solo afectaba al propietario, pero rompía la semántica del contrato
  y permitía borrados irreversibles por error o por un script.
- **Remediación aplicada:** la purga exige `state = 'deleted'` y responde `400 BAD_REQUEST`
  si el elemento no está en la papelera; una carpeta en papelera con archivos activos
  responde `409 CONFLICT`.
- **Verificación:** purgar un archivo activo → `400` y el archivo sigue accesible (`200`);
  flujo legítimo (borrar → purgar) → `204` y después `404`.

### F-12 · BAJO · Descargas y previews sin `Cache-Control` — CORREGIDO Y VERIFICADO

- **Archivo:** `server/files.js:230-250` (`buildFileStream` incluye ahora
  `Cache-Control: no-store` en las cabeceras comunes a descarga y preview).
- **Descripción original:** el contenido descifrado podía quedar en cachés del navegador o
  de proxies intermedios; en equipos compartidos aumentaba la exposición.
- **Remediación aplicada:** `Cache-Control: no-store` en descargas y previsualizaciones;
  documentado en `docs/API.md`.
- **Verificación:** `GET /api/files/:id/download` y `.../preview` →
  `cache-control: no-store` en ambos casos.

### F-13 · BAJO · Sin límites generales de peticiones / registro — ABIERTO

- **Archivos:** `server/app.js` (sin limitador global), `server/auth.js:613-660`
  (`register` no aplica `ratelimit.hit`).
- **Descripción:** no hay límite general por IP ni concurrencia por usuario. El registro
  público está desactivado por defecto (control compensatorio), pero si se habilita, cada
  alta ejecuta un scrypt y crea filas sin freno. Dentro de la LAN y con autenticación el
  riesgo es bajo.
- **Remediación propuesta:** limitar `register` por IP (p. ej. 5/hora) cuando
  `registrationEnabled` y valorar un limitador global/concurrencia en el router.

### F-14 · BAJO · La cuota no cuenta versiones ni papelera — ACEPTADO (RESIDUAL)

- **Archivos:** `server/files.js:640` (cuota por `upload.size - prevSize`), `:760` y
  `:929` (papelera), `:961,991,1034` (purga).
- **Descripción:** `users.used_bytes` solo refleja la versión activa de cada archivo. Las
  versiones históricas (hasta `versionRetention = 20` blobs por archivo) y los elementos en
  papelera (30 días) no consumen cuota, por lo que un usuario con 1 GB de cuota puede
  ocupar del orden de 20 veces más en disco (y más con muchas versiones). Es una decisión
  de diseño coherente con la corrección de doble descuento, pero permite agotar el disco
  sin superar la cuota.
- **Decisión:** riesgo residual **aceptado** (comportamiento documentado). Mitigación:
  vigilar el espacio libre del volumen (`GET /api/admin/stats`) y ajustar
  `versionRetention`/`trashRetentionDays` según la capacidad real.

### F-15 · BAJO · Códigos de recuperación de 8 caracteres (contrato: 10) — CORREGIDO Y VERIFICADO

- **Archivo:** `server/auth.js:21,191-199`.
- **Descripción original:** el contrato §3 dice "10 códigos de 10 caracteres"; la
  implementación generaba 10 códigos de 8 caracteres (`XXXX-XXXX`, 40 bits por código), en
  desacuerdo con el contrato y con menos margen frente a fuerza bruta (limitada por el
  login, no obstante).
- **Remediación aplicada:** 10 códigos de **10 caracteres** significativos
  (`XXXXX-XXXXX`, 50 bits por código), mantenidos como HMAC en la base.
- **Verificación:** `POST /api/auth/2fa/setup` devuelve 10 códigos con 10 caracteres
  significativos cada uno (ejemplo `WTM44-TK6XK`).

### F-16 · BAJO · Endurecimiento del agente de sincronización — ACEPTADO PARCIALMENTE

- **Archivo:** `sync/sync-agent.js`.
- **Puntos:**
  1. `normalizeConfig` (`:419-461`) acepta `http://` sin aviso; si el usuario configura
     `http`, el token Bearer viaja en claro. Los tests lo usan, pero en producción debería
     exigirse `https://` salvo `--insecure` explícito o un `allowHttp` documentado.
  2. `download()` (`:848-877`) no impone tamaño máximo: un servidor comprometido o
     malicioso podría llenar el disco local. `MAX_JSON_RESPONSE` (16 MiB) solo cubre JSON.
  3. `safeRemoteName` (`:206-214`) rechaza separadores y caracteres de control, pero no
     nombres reservados de Windows (`CON`, `NUL`, `AUX`, `COM1`…) ni punto final (Windows
     lo elimina), lo que puede provocar colisiones/errores de escritura con nombres
     remotos extraños.
  4. **Correcto y verificado:** `assertSafeRel`/`absFromRel` impiden `..` y rutas
     absolutas; los nombres remotos se validan; el token solo vive en
     `<dataDir>\sync\session.json` (modo 0600) y nunca se registra; TLS valida el
     certificado con `caFile` y `--insecure` es explícito; sha256/tamaño se verifican al
     descargar; las copias de conflicto usan nombre saneado.
- **Decisión:** riesgo residual **aceptado parcialmente**. El valor por defecto es HTTPS
  con validación de certificado y `--insecure` es explícito; usar `http://` requiere que el
  operador lo escriba a conciencia (uso de pruebas). El resto (tope de descarga y nombres
  reservados de Windows) queda como endurecimiento pendiente para la próxima iteración.

### F-17 · BAJO · `healthcheck.ps1` acepta cualquier certificado en su chequeo local

- **Archivo:** `scripts/healthcheck.ps1:62-73`.
- **Descripción:** desde la refactorización, la excepción TLS se limita a la **petición**
  del autodiagnóstico (`HttpWebRequest.ServerCertificateValidationCallback`), no a toda la
  sesión de PowerShell; el script solo la usa para comprobar `/api/health` y está
  documentado. Si se ejecuta con una `-Url` manipulada, esa comprobación podría aceptar un
  certificado ajeno, pero no afecta al tráfico real. Riesgo bajo y acotado.
- **Remediación propuesta (opcional):** restringir la excepción a `localhost`/`127.0.0.1`
  o fijar la huella de `<dataDir>\certs\server.crt`; mantener el alcance por petición.

### F-18 · BAJO · Sin rotación/retención de logs ni de auditoría — PARCIALMENTE CORREGIDO

- **Archivos:** `server/util.js:260-300` (rotación de `app.log`), `server/index.js:127-191`
  (la limpieza periódica no purga `audit`).
- **Descripción:** `app.log` y la tabla `audit` crecían sin límite. Combinado con F-09 y con
  ataques de fuerza bruta podía agotar el disco.
- **Remediación aplicada:** `app.log` rota a 5 MiB (`app.log` → `app.log.1`, una
  generación), y los campos de auditoría están acotados (F-09). La tabla `audit` **sigue sin
  retención automática**.
- **Decisión:** retención de auditoría **aceptada como residual** para no destruir
  evidencia; se recomienda exportar/anclar el último HMAC y archivar periódicamente.

### F-19 · BAJO · `trustProxy` no implementado

- **Archivo:** `server/util.js:194-197` (`ipOf` usa solo `req.socket.remoteAddress`).
- **Descripción:** `config.trustProxy` existe pero no se usa. Detrás de un proxy inverso,
  todos los clientes comparten la IP del proxy: los límites por IP se convierten en un
  límite global y los logs/auditoría pierden la IP real. Documentado como limitación en
  `docs/SEGURIDAD.md`.
- **Remediación propuesta:** si se documenta el uso con proxy, implementar
  `X-Forwarded-For` con lista blanca de proxies; si no, eliminar la opción confusa.

### F-20 · BAJO · Endurecimiento de transporte y cookie

- **Archivos:** `server/util.js:143-166` (sin `Strict-Transport-Security`),
  `server/auth.js:413-419` (cookie `np_session` sin prefijo `__Host-`).
- **Descripción:** HSTS no aplica a IP/autofirmado y está documentado como limitación; el
  prefijo `__Host-` añadiría protección contra fijación desde subdominios (no hay
  subdominios en este despliegue). Sin impacto práctico en el modelo actual; se anota como
  endurecimiento futuro.

### F-21 · BAJO · ACL de `dataDir`/`keys/` no aplicada por los scripts

- **Archivos:** `scripts/setup.ps1` (crea directorios, no aplica `icacls`),
  `scripts/make-cert.ps1:129-135` (solo restringe `server.pfx.pass`).
- **Descripción:** `docs/CONTRATO.md` §4 afirma que los scripts crean los directorios "con
  modo restrictivo en Windows vía `icacls`". En la práctica no se aplica ninguna ACL al
  `dataDir` ni a `keys/`; la protección depende de la ACL heredada de
  `%LOCALAPPDATA%` (por usuario, con `SYSTEM` y administradores). Tras F-07 (tareas como el
  usuario, sin `SYSTEM`) el riesgo es menor, pero el contrato sigue afirmando algo que los
  scripts no hacen y `docs/SEGURIDAD.md` recomienda las órdenes `icacls` manuales.
- **Remediación propuesta:** añadir un paso de ACL en `setup.ps1` (usuario, sin herencia) o
  enmendar `docs/CONTRATO.md` §4 para describir la realidad (herencia de `%LOCALAPPDATA%`).

### F-22 · BAJO · `uncaughtException` continúa el proceso

- **Archivo:** `server/index.js:235-240`.
- **Descripción:** tras una excepción no controlada el proceso puede quedar en estado
  inconsistente (transacción a medias, streams abiertos). Se registra y se sigue; para un
  servicio de archivos es preferible un reinicio controlado. También es lo que evitó que
  F-01 tumbara el proceso (a costa de acumular peticiones colgadas).
- **Remediación propuesta:** registrar el error y programar un cierre ordenado
  (`shutdown('uncaught')`) dejando que el gestor de tareas lo reinicie; mantener el
  registro como evidencia.

### F-23 · BAJO · Observaciones funcionales (no de seguridad) — PARCIALMENTE RESUELTO

1. **Preview de PDF (resuelto):** `server/app.js` aplicaba `X-Frame-Options: DENY` y
   `frame-ancestors 'none'` globalmente, lo que bloqueaba el `<iframe>` del visor de PDF.
   Ahora `/api/files/:id/preview` para `application/pdf` responde con
   `X-Frame-Options: SAMEORIGIN` y `frame-ancestors 'self'` (`files.js:714-728`),
   manteniendo `nosniff`, `Cache-Control: no-store` y CSP `default-src 'none'`; el resto de
   tipos sigue con `DENY`. Además la allowlist de inline excluye HTML y SVG.
2. **QR de 2FA (pendiente, funcional):** `public/settings.js` muestra el secreto y la URI
   `otpauth://` pero no genera el QR en canvas; sin impacto de seguridad.
3. **`GET /api/health`** revela la versión de la aplicación; útil para operación, riesgo
   informativo mínimo.

---

## 3. Áreas revisadas que resultaron correctas

### 3.1 XSS / inyección en el panel web — correcto

- No hay `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` con datos
  controlados por el usuario. El único `innerHTML` (`public/ui.js:447`) inserta la
  constante local `ICON_SYMBOLS` (sprite SVG).
- Todo dato dinámico (nombres de archivo/carpeta, usuarios, correos, detalles de auditoría,
  mensajes de error) se inserta con `textContent` o mediante `el('...', { text })`
  (`public/ui.js:307-355`). Los atributos se asignan con `setAttribute`/propiedades
  (`title`, `aria-label`, `data-*`, `value`), que no interpretan HTML.
- No hay `href`/`src` con valores controlados por el usuario: los enlaces de descarga usan
  `URL.createObjectURL(blob)` y los `href` internos son rutas hash con IDs numéricos. No
  hay `target="_blank"` sin `noopener`.
- No hay `eval`, `new Function`, `setTimeout` con cadenas, `srcdoc` ni manejadores inline;
  las pruebas `tests/web.test.js` validan la CSP y la ausencia de JS/CSS inline.
- La CSP es estricta (`default-src 'self'`, `script-src 'self'`, `style-src 'self'`,
  `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`) y se aplica también a
  API y previews; las previsualizaciones añaden `default-src 'none'; sandbox` y una
  allowlist cerrada de MIME que **nunca** incluye `text/html` ni `image/svg+xml`, por lo que
  contenido subido no ejecuta scripts. Solo el PDF permite `frame-ancestors 'self'` para el
  visor embebido del panel.

### 3.2 IDOR / control de acceso por objeto — correcto (verificado con PoC)

`server/files.js`, `server/shares.js` y `server/admin.js` filtran por `user_id` en todas
las consultas de objetos. Se ejecutó una prueba con dos usuarios y un archivo de `ana`;
`beto` intentó 10 operaciones cruzadas y **todas** devolvieron `404 NOT_FOUND`:

| Operación de `beto` sobre el archivo de `ana` | Resultado |
|---|---|
| `GET /api/files/:id` | 404 |
| `GET /api/files/:id/download` | 404 |
| `GET /api/files/:id/preview` | 404 |
| `GET /api/files/:id/versions` | 404 |
| `PATCH /api/files/:id` (renombrar) | 404 |
| `POST /api/files/:id/versions/1/restore` | 404 |
| `DELETE /api/files/:id` | 404 |
| `POST /api/shares` con `fileId` ajeno | 404 |
| `DELETE /api/trash/file/:id` ajeno | 404 |
| `POST /api/files/upload/init` con `fileId` ajeno | 404 |

También se verificó que las subidas, versiones, papelera, búsqueda, feed de cambios y
listado se filtran por usuario, y que el panel de administración no expone contenido de
usuarios.

### 3.3 Path traversal — correcto (verificado con PoC)

- `GET /..%2fserver%2fconfig.js`, `/%2e%2e/server/config.js`,
  `/..%5c..%5cserver%5cconfig.js`, `/public/../server/config.js` → todos `404`.
- `server/app.js:111-160` resuelve la ruta estática y exige que quede dentro de `public/`.
- `server/storage.js:13-24,39-55` valida `uid`, versión e índice antes de construir rutas;
  los nombres de usuario nunca se usan como rutas.
- `server/cli.js:299-304` (`safeRel`) rechaza rutas absolutas y `..` al restaurar un
  respaldo; `sync/sync-agent.js:171-195` (`assertSafeRel`/`absFromRel`) hace lo propio con
  los nombres remotos.

### 3.4 SQL — correcto

Todas las consultas usan parámetros `?` (`node:sqlite`). Las únicas interpolaciones son
listas de marcadores generadas a partir de arrays internos (`server/files.js:162-176`) y
nombres de columnas fijos en `server/admin.js:198`; no hay interpolación de valores de
usuario. No se encontraron `exec`/`spawn`/`eval` peligrosos en `server/` (solo
`db.exec` con SQL constante y regex).

### 3.5 CSRF, sesiones y autenticación — correcto

- Mutación por cookie sin `X-CSRF-Token` → `403 FORBIDDEN` (PoC).
- Token Bearer sin CSRF → operación permitida (`201`), conforme al contrato (PoC).
- Cookie `np_session` con `HttpOnly`, `Secure` (si TLS), `SameSite=Strict`, `Path=/` y TTL
  de 12 h; token de 32 bytes aleatorios con solo `sha256` en la base.
- Revocación por sesión, cambio de contraseña revoca las demás, deshabilitar usuario
  revoca todas; `last_seen` limitado a 1 escritura/minuto.
- Bloqueo tras 5 fallos (15 min) y límites 20/15 min por IP y 10/15 min por IP+usuario;
  misma respuesta para usuario inexistente y contraseña incorrecta, con scrypt ficticio
  para igualar tiempos.
- 2FA TOTP (RFC 6238, ±1, anti-replay por `totp_last_step`), códigos de recuperación de un
  solo uso y límites de intentos compartidos con el login.

### 3.6 Criptografía — correcta en parámetros y construcción

- AES-256-GCM, IV de 12 bytes aleatorio por operación, tag de 16 bytes, AAD por trozo
  `np-file-v1|uid|version|index|totalChunks`; formato de registro `u32 ctLen | u32 ptLen |
  nonce | ct | tag`; lectura por rangos descifrando solo los trozos necesarios y
  verificación de que no sobran/faltan trozos (detecta truncamiento y reordenamiento).
- DEK de 32 bytes por versión, envuelta con KEK derivada por HKDF; nombres cifrados y
  unicidad por HMAC; scrypt `N=32768, r=8, p=1` con `timingSafeEqual`; tokens firmados con
  HMAC-SHA256 y comparación en tiempo constante; `keyCheck` impide mezclar llave y base.
- TOTP: secreto cifrado con AAD `np-totp-v1`; replay rechazado (PoC de la suite de auth).
- Auditoría: la cadena **sí** detecta alteraciones de `action`/`detail` (PoC: cambiar
  `detail` → `{ok:false, brokenAt:1}`), y el respaldo `.npbackup` autentica cada archivo con
  su ruta como AAD y deriva la clave con scrypt.

### 3.7 Enlaces compartidos — correcto salvo F-03

- Token de 32 bytes aleatorios; en la base solo `sha256`; expiración, `maxDownloads` con
  incremento atómico condicional y revocación; contraseña con scrypt; cookie de desbloqueo
  firmada con `purpose='share-access'` y TTL de 1 h; el contador no se supera (probado en
  la suite de datos); sin acceso a archivos de otros usuarios.

### 3.8 Logs y auditoría — sin secretos tras F-02

- Tras la corrección de F-02, `app.log` no contiene tokens de enlaces ni contraseñas; los
  nombres de archivo no aparecen en logs ni auditoría (solo IDs numéricos y `uid`
  aleatorios); los mensajes de error del API no revelan detalles internos.
- La auditoría guarda usuario, IP, acción, objetivo (ID) y detalle canónico; no guarda
  hashes, secretos, tokens ni nombres.

### 3.9 Agente de sincronización — correcto salvo F-16

- TLS con `caFile` por defecto (`<dataDir>/certs/server.crt`), `rejectUnauthorized:false`
  solo con `--insecure` explícito; el token Bearer se guarda únicamente en
  `<dataDir>\sync\session.json` (modo 0600), nunca la contraseña, y no aparece en logs
  (probado por `tests/sync.test.js`); nombres remotos saneados y rutas confinadas a
  `localDir`; verificación sha256/tamaño al descargar; detección de conflictos con copia
  fechada; lock de instancia; log rotativo.

### 3.10 Scripts PowerShell — sin secretos en la línea de comandos

- Contraseñas y frases de paso se leen con `Read-Host -AsSecureString` y se envían al
  proceso hijo **por stdin** (`scripts/lib.ps1:128-161,241-281`, `scripts/backup.ps1:51-67`,
  `scripts/setup.ps1:118-142`); nunca aparecen como argumentos.
- La frase de paso del PFX se genera aleatoria, se escribe en archivo y se restringe con
  `icacls`; el certificado temporal se elimina del almacén del usuario.
- Rutas con espacios entrecomilladas en `start.ps1:69-81` y en las tareas programadas
  (`install-task.ps1:74`); ambas tareas se ejecutan al iniciar sesión, sin administrador.

---

## 4. Limitaciones de esta revisión

- No es un pentest de red ni un análisis de malware: no se probaron ataques físicos,
  volcados de memoria, ni explotación de vulnerabilidades de Windows/Node/OpenSSL.
- No se hizo fuzzing automatizado de HTTP ni de los formatos de archivo; el análisis de
  entradas fue dirigido por los flujos del contrato.
- Las pruebas de concepto se ejecutaron con la aplicación real pero con `dataDir` temporal
  y TLS desactivado, sobre `127.0.0.1`; no se atacó la instancia productiva.
- El tiempo de ejecución de scrypt se midió de forma cualitativa; no se hizo un estudio
  formal de entropía del sistema.
- Las observaciones operativas (ACL, firewall, tareas) deben verificarse en el equipo de
  despliegue real, que puede diferir del entorno de revisión.

---

## 5. Registro de correcciones verificadas

| Hallazgo | Corrección | Verificación |
|---|---|---|
| F-01 | `server/app.js`: `try/catch` en `decodeURIComponent` (`:84-89`) y en la llamada a `matchRoute` (`:237-243`); `server/index.js`: `requestTimeout=300_000`, `headersTimeout=60_000`, `maxConnections=512` (`:81-86`) | PoC `GET /api/files/%` → `400 BAD_REQUEST`, sin `unhandledRejection` ni conexión colgada |
| F-02 | `server/app.js`: `redactPath()` (`:178-182`) aplicado a `log.info/warn/error` (`:302-315`) | PoC con enlace real: el token ya no aparece en `app.log`; se registra `:token` |
| F-03 | `server/shares.js`: mínimo de 8 caracteres en la contraseña del enlace (`:99-106`) y `ratelimit.hit('share-unlock:<id>:<ip>', 10, 15 min)` en `publicUnlock` (`:205-233`) | PoC: contraseña `"a"` → `400`; contraseña válida → `201`; 15 intentos fallidos → 10×`401` y luego `429` |
| F-04 | `server/admin.js`: al cambiar `password` se revocan todas las sesiones del usuario; si el admin cambia la suya, solo se conserva la actual (`revokeUserSessionsExcept`, `:207-215`) | PoC: PATCH → `200`; cookie antigua → `401`; login con la nueva contraseña → `200` |
| F-05 | `server/auth.js`: `setup2fa` exige `{password}` cuando el 2FA ya está activo y audita `2fa.setup` (`:552-583`) | PoC: setup sin contraseña → `401`; contraseña incorrecta → `401`; correcta → `200`; auditoría `2fa.setup` presente |
| F-07 | `scripts/install-task.ps1`: servidor y agente al iniciar sesión del usuario, `LogonType Interactive`, `RunLevel Limited`, sin `SYSTEM` ni administrador (`:63-110`) | Revisión del script + `docs/DESPLIEGUE.md`; `.ps1` validados por el parser de PowerShell 5.1 (suite 89/89) |
| F-08 | `scripts/setup.ps1`: regla de firewall con `-Profile Private` (`:153,161,168`) | Revisión del script; documentación coherente con `docs/SEGURIDAD.md` §6.2 |
| F-09 | `server/auth.js:320` (login acota el nombre a 64) y `server/audit.js:71-81` (cotas de acción/usuario/IP 64, objetivo 200, detalle 4096) | PoC: login con usuario de 200 KB → `401`; registro de auditoría con `username` de 64 caracteres |
| F-11 | `server/files.js`: la purga exige `state = 'deleted'` (`400` si está activo, `409` si la carpeta contiene activos) | PoC: purgar activo → `400` y sigue visible; ciclo borrar→purgar → `204` y `404` |
| F-12 | `server/files.js`: `Cache-Control: no-store` en descargas y previews (`:247`) | PoC: `download` y `preview` devuelven `cache-control: no-store` |
| F-15 | `server/auth.js`: 10 códigos de 10 caracteres significativos (`XXXXX-XXXXX`, 50 bits) | PoC: `2fa/setup` devuelve 10 códigos, todos de 10 caracteres significativos |
| F-18 (parcial) | `server/util.js`: rotación de `app.log` a 5 MiB (`app.log.1`); auditoría acotada por F-09 | Rotación verificada por revisión de código y suite; retención de `audit` aceptada como residual |

Las correcciones se verificaron con la aplicación real (PoCs con `dataDir` temporal) y con la
suite `node --test "tests/*.test.js"` → **89/89 en verde** (incluye pruebas de regresión
nuevas para F-01, F-03, F-05 y F-09).

---

## 6. Riesgos residuales aceptados conscientemente

Por decisión del responsable del proyecto, se aceptan y documentan los siguientes
residuales (sin plan de corrección inmediato):

1. **La cuota no contabiliza versiones históricas ni papelera (F-14).**
   `users.used_bytes` refleja solo la versión activa. Con `versionRetention = 20` y 30 días
   de papelera, un usuario puede ocupar en disco varias veces su cuota. Se considera
   comportamiento documentado; se recomienda vigilar el espacio libre del volumen
   (`GET /api/admin/stats`) y, si es necesario, limitar `versionRetention`/la cuota real.
2. **La cadena de auditoría no cubre la columna `username` (F-10).** El HMAC encadena
   `user_id` (y acción, objetivo, detalle e IP) pero no el nombre mostrado. Un atacante con
   escritura en la base puede alterar el nombre de una entrada intermedia sin romper la
   cadena; `user_id` sigue autenticado. Se acepta por compatibilidad con el formato del
   contrato; los respaldos periódicos y la revisión de la cadena son la mitigación.
3. **La tabla `audit` no tiene retención automática (F-18, en parte).** `app.log` ya rota a
   5 MiB, pero la limpieza periódica no purga la auditoría, que crece de forma indefinida.
   Se acepta para no destruir evidencia; se recomienda exportar/anclar periódicamente el
   último HMAC y archivar.
4. **El agente de sync acepta `http://` si el usuario lo configura explícitamente
   (F-16.1).** El valor por defecto es `https://` con validación de certificado; un
   `serverUrl` `http://` solo aparece si el usuario lo escribe en `config.json` o en
   `login` (uso previsto para pruebas locales). En la próxima iteración se añadirá un aviso
   visible al usar `http://` fuera de `localhost`; se acepta el riesgo por ser una decisión
   explícita del operador.

---

## 7. Conclusión

La implementación parte de una base de seguridad sólida: criptografía correctamente
construida (GCM con AAD por trozo, DEK por versión, derivación HKDF, scrypt con comparación
en tiempo constante), aislamiento por usuario sin IDOR detectado, ausencia de XSS/DOM
explotable, resistencia a path traversal, CSRF correcto y auditoría verificable. Los
problemas encontrados son de endurecimiento y de operación, no de bypass de
confidencialidad o de autenticación. Al cierre de esta revisión están **corregidos y
verificados** el DoS no autenticado (F-01), la fuga de tokens en logs (F-02), la fuerza
bruta en enlaces (F-03), la revocación de sesiones al resetear contraseñas (F-04), la
desactivación silenciosa de 2FA (F-05), la tarea del servidor como `SYSTEM` y el firewall
`Any` (F-07/F-08), el truncamiento de auditoría (F-09), la purga de activos (F-11), la caché
de contenido descifrado (F-12), los códigos de recuperación (F-15) y la rotación de
`app.log` (F-18 parcial). F-06 se resolvió enmendando el contrato (AAD `np-meta-v1`). No
queda ningún hallazgo CRÍTICO ni ALTO abierto; los residuales aceptados están en la sección
6. La suite de pruebas (89/89) se ejecutó de nuevo tras las correcciones.
