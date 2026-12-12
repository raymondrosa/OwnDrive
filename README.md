# OwnDrive (Nube Privada)

> La instancia se muestra como **OwnDrive**. El nombre es configurable con
> scripts\set-instance-name.ps1 -Name <nombre>

Nube de archivos personal autoalojada, tipo OneDrive, para Windows 11. Multiusuario,
HTTPS, cifrado AES-256-GCM en reposo, versiones, papelera, enlaces compartidos y
sincronización automática de una carpeta local. **Node.js puro: cero dependencias npm.**

> El servidor custodia los datos y la llave maestra: cifra en reposo y protege el tránsito,
> pero **no es cifrado de extremo a extremo**. Lea `docs/SEGURIDAD.md` antes de usarlo con
> información sensible.

---

## ¿Qué es?

Un servicio que se ejecuta en tu propio equipo y te da:

- Un **panel web** para subir, organizar, previsualizar, versionar y compartir archivos.
- Una **API HTTP** estable para clientes y automatizaciones.
- Un **agente de sincronización** que mantiene una carpeta local al día con el servidor.
- **Usuarios y cuotas** independientes, con administración y auditoría.

Todo vive en un directorio de datos privado (`%LOCALAPPDATA%\NubePrivada` por defecto):
base SQLite, blobs cifrados, llave maestra, certificados y logs. Nada se guarda dentro del
repositorio.

## Características principales

| Área | Detalle |
|---|---|
| **Seguridad** | AES-256-GCM en reposo (contenido, nombres y secretos), scrypt para contraseñas, HKDF-SHA256 para subclaves, TLS 1.2+, CSRF, cabeceras CSP/`nosniff`/`DENY`, sesiones revocables, bloqueo por intentos fallidos, 2FA TOTP con códigos de recuperación |
| **Panel web** | Estilo OneDrive: navegación con migas, vista de lista/cuadrícula, arrastrar y soltar, progreso por trozos, previsualización, búsqueda, papelera, ajustes y panel de administración. HTML/CSS/JS nativo, coherente con la CSP estricta (sin scripts ni estilos inline) |
| **Vistas previas** | Imágenes, PDF, texto, audio/vídeo y documentos de Office/OpenDocument (Word, Excel, PowerPoint) convertidos a PDF en el servidor con Microsoft Office o LibreOffice. Navegación con flechas (Anterior/Siguiente) entre los archivos de la carpeta |
| **Apariencia** | Fondo de pantalla personalizado desde *Ajustes* (por navegador) y temas claro/oscuro |
| **Renombrado masivo** | Selecciona varios archivos y aplica prefijo, sufijo, reemplazo de texto o numeración secuencial, con vista previa antes de aplicar |
| **Subida de carpetas** | Carpetas completas con opción de reemplazar todos los archivos existentes (guardando versión anterior) o preguntar conflicto por conflicto |
| **Versiones** | Cada subida de un archivo existente crea una nueva versión; historial y restauración; retención configurable (20 por defecto) |
| **Papelera** | Borrado en cascada, restauración con ancestros, purga manual y vaciado; retención automática de 30 días |
| **Enlaces compartidos** | Enlaces públicos con contraseña opcional, caducidad, máximo de descargas y revocación; token solo hasheado en la base |
| **Sincronización** | Agente de escritorio que vigila una carpeta local, usa tokens Bearer, sube por trozos reutilizables, descarga cambios, resuelve conflictos con copias fechadas y se ejecuta al iniciar sesión |
| **Administración** | Usuarios, cuotas, estado, estadísticas de disco y verificación de la cadena de auditoría HMAC |
| **Auditoría** | Registro encadenado por HMAC de autenticación, sesiones, contraseñas, 2FA, archivos, enlaces y administración; verificación con un comando |
| **Cero dependencias** | Solo módulos nativos de Node (`node:sqlite`, `node:crypto`, `node:https`, `node:fs`, `node:stream`…). No hay `node_modules` ni instalación de paquetes |
| **Respaldos** | Copia cifrada autocontenida `.npbackup` (AES-256-GCM + scrypt con frase de paso), verificación y restauración |

## Requisitos

- **Windows 11** (el diseño y los scripts están pensados para Windows; el servidor es
  Node.js estándar).
- **Node.js 24** (probado con v24.21.0; se usa `node:sqlite`, disponible desde Node 22.5).
  En este entorno el binario está en
  `C:\Program Files\nodejs\node.exe`;
  si `node` no está en el `PATH`, use esa ruta completa.
- **Windows PowerShell 5.1** (incluido en Windows 11) o **PowerShell 7** (`pwsh`) para
  los scripts de instalación y operación.
- Un **certificado TLS** (se puede generar uno autofirmado con `scripts/make-cert.ps1`).
- No se necesita npm, git, Docker ni permisos de administrador para el funcionamiento
  diario (sí para instalar el certificado en el almacén de máquina y para la tarea
  programada, según el caso).
- Espacio en disco para los datos y el directorio de respaldos.

## Instalación rápida

```powershell
# 1) Preparar el entorno (dataDir, certificado TLS, llave maestra, base de datos,
#    usuario administrador y, opcionalmente, firewall y tareas programadas)
pwsh -File .\scripts\setup.ps1
#    Con Windows PowerShell: powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2) Si setup no creó el administrador (p. ej. sin consola interactiva), créelo aquí
node server/cli.js create-user --username ana --admin

# 3) Arrancar el servidor
pwsh -File .\scripts\start.ps1
#    o, en primer plano:
node server/index.js
```

Abra `https://localhost:8443` e inicie sesión. Las instrucciones detalladas —certificado
de confianza, firewall, tarea programada al iniciar sesión, respaldos, actualización y
diagnóstico— están en **`docs/DESPLIEGUE.md`**.

### Instalación en dos clics (recomendada en este equipo)

1. **`Instalar.bat`** — doble clic. Crea `%LOCALAPPDATA%\NubePrivada`, el certificado TLS,
   la llave maestra, la base de datos y te pide el **usuario y la contraseña del
   administrador** (mínimo 12 caracteres). Al terminar te muestra el comando exacto para
   confiar en el certificado.
2. **`Iniciar.bat`** — doble clic. Arranca el servidor y comprueba `/api/health`.
   Abre `https://localhost:8443` (o `https://<IP-LAN>:8443` desde otro equipo de la red).
3. Confía en el certificado **una sola vez** en cada equipo: importa
   `...\certs\server.crt` en «Entidades de certificación raíz de confianza» del usuario.
   Para detener el servidor: **`Detener.bat`**.

Sincronización automática de una carpeta (tipo OneDrive):

```powershell
# Inicia sesion una sola vez (guarda un token revocable, nunca la contrasena)
node sync\sync-agent.js login
# Arranque el agente al iniciar sesion y, opcionalmente, el servidor
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1
```

La carpeta local por defecto es `%USERPROFILE%\NubePrivada` y se configura en
`%LOCALAPPDATA%\NubePrivada\sync\config.json`. Los conflictos se resuelven conservando
ambas versiones (la local se renombra con la fecha y el equipo).

### Primeros pasos si prefiere hacerlo a mano

```powershell
# Crear la estructura y la llave maestra, y comprobar la base
node server/cli.js init

# Generar certificado autofirmado si no existe
pwsh -File .\scripts\make-cert.ps1

# Crear usuarios (la contraseña se lee por stdin o por consola)
node server/cli.js create-user --username ana --admin --quota-gb 20

# Arrancar (TLS activo por defecto, puerto 8443)
node server/index.js
```

Si necesita probar sin TLS (solo en `127.0.0.1`):

```powershell
$env:NP_TLS = '0'
$env:NP_HOST = '127.0.0.1'
$env:NP_PORT = '8080'
node server/index.js
```

## Cómo se usa

1. **Inicie sesión** en el panel web. Si el administrador le activó la cuenta, puede
   configurar 2FA en *Ajustes* (se muestran 10 códigos de recuperación una única vez).
2. **Suba archivos** arrastrándolos al panel o con el selector; el progreso es por trozos.
3. **Organice** con carpetas, renombrar y mover; el botón de descarga funciona también con
   archivos grandes (soporte de `Range`).
4. **Comparta** con un enlace: opcionalmente con contraseña, caducidad y límite de
   descargas; revocable en cualquier momento.
5. **Sincronice** una carpeta local con el agente:

   ```powershell
   node sync/sync-agent.js --help
   # El agente se configura con la URL del servidor y credenciales y se instala
   # como tarea al iniciar sesión con scripts/install-task.ps1
   ```

6. **Administre** usuarios, cuotas y auditoría desde *Administración* o con el CLI.

## Estructura del proyecto

```
NubePrivadaHarness/
├── package.json              # metadatos y scripts (start, test, sync, user)
├── server/                   # servidor y núcleo
│   ├── index.js              # arranque HTTPS/HTTP, limpieza periódica, apagado ordenado
│   ├── app.js                # router, autenticación, CSRF, cabeceras, estáticos
│   ├── config.js             # carga/valida configuración y rutas del dataDir
│   ├── util.js               # ApiError, lectura de cuerpos, validación, cookies, logs
│   ├── crypto.js             # AES-256-GCM por trozos, scrypt, HKDF, TOTP, tokens
│   ├── db.js                 # SQLite (node:sqlite), esquema v1, transacciones
│   ├── storage.js            # blobs cifrados por versión y trozos de subida
│   ├── files.js              # carpetas, archivos, subidas, versiones, papelera, sync
│   ├── shares.js             # enlaces compartidos (propietario y acceso público)
│   ├── auth.js               # login, sesiones, CSRF, 2FA, registro
│   ├── audit.js              # cadena de auditoría HMAC y verificación
│   ├── admin.js              # usuarios, cuotas, estadísticas, auditoría
│   ├── ratelimit.js          # límite de intentos en memoria
│   └── cli.js                # init, usuarios, info, backup/restore, audit-verify
├── public/                   # panel web (HTML, CSS y JS nativos, sin frameworks)
├── sync/                     # agente de sincronización automática de carpeta
├── scripts/                  # setup, start/stop, backup, certificado, tarea, healthcheck
├── tests/                    # pruebas con node:test (unitarias, datos, auth, web, sync, e2e)
└── docs/                     # CONTRATO, SEGURIDAD, API, DESPLIEGUE, REVISION-SEGURIDAD
```

Los datos **no** están en el repositorio: viven en `dataDir`
(`%LOCALAPPDATA%\NubePrivada` por defecto):

```
%LOCALAPPDATA%\NubePrivada\
├── keys\master.key           # llave maestra (32 B, 0600) — crítico, respáldela
├── nube.db                   # SQLite (WAL)
├── blobs\<xx>\<uid>\<v>.blob # contenido cifrado por versión
├── uploads\                  # trozos temporales de subidas en curso
├── certs\                    # certificado TLS (PFX o PEM)
├── logs\app.log              # log JSON por línea
├── tmp\                      # temporales (snapshots de respaldo)
├── run\server.pid            # PID del proceso
└── config.json               # configuración efectiva
```

## Cómo funciona (resumen)

- El servidor arranca por HTTPS con un certificado propio; `NP_TLS=0` solo para pruebas.
- La **llave maestra** se crea en el primer arranque y deriva con HKDF subclaves para
  envolver DEKs, cifrar nombres, firmar tokens y encadenar la auditoría.
- Cada archivo se cifra en trozos de 1 MiB con AES-256-GCM y una **DEK por versión**; la
  DEK se guarda envuelta con la KEK. La AAD de cada trozo ata `uid`, versión, índice y
  total, impidiendo reordenar o truncar.
- Las contraseñas usan scrypt; las sesiones y los enlaces guardan solo hashes; el 2FA usa
  TOTP con anti-replay.
- Las mutaciones por cookie exigen `X-CSRF-Token`; los tokens Bearer no usan CSRF.
- Cada acción sensible entra en una cadena de auditoría HMAC verificable.

Detalles exhaustivos en **`docs/SEGURIDAD.md`**; referencia HTTP completa en
**`docs/API.md`**.

## Comandos útiles

```powershell
# Arrancar / detener
node server/index.js                 # primer plano
pwsh -File .\scripts\start.ps1       # en segundo plano con estado
pwsh -File .\scripts\stop.ps1

# Usuarios y diagnóstico
node server/cli.js init
node server/cli.js create-user --username ana --admin
node server/cli.js reset-password --username ana
node server/cli.js info
node server/cli.js audit-verify      # 0 = cadena íntegra; 2 = cadena rota

# Respaldos cifrados (frase de paso por consola)
node server/cli.js backup --out D:\Respaldos\nube-2026-01-31.npbackup
node server/cli.js restore --in D:\Respaldos\nube-2026-01-31.npbackup --check
node server/cli.js restore --in D:\Respaldos\nube-2026-01-31.npbackup --data-dir D:\restaurado

# Sincronización
node sync/sync-agent.js --help
pwsh -File .\scripts\install-task.ps1
pwsh -File .\scripts\healthcheck.ps1
```

## Pruebas

Requieren Node 24 y no usan la red externa. Se ejecutan con el runner nativo:

```powershell
node --test "tests/*.test.js"
```

También se pueden ejecutar por archivo:

| Archivo | Qué cubre |
|---|---|
| `tests/crypto.test.js` | KDF, cifrado por trozos, nombres, TOTP, tokens, cadena HMAC |
| `tests/data.test.js` | Carpetas, subidas, versiones, papelera, enlaces |
| `tests/auth.test.js` | Login, sesiones, CSRF, bloqueo, 2FA, auditoría |
| `tests/web.test.js` | Panel estático y coherencia de rutas con el contrato |
| `tests/sync.test.js` | Agente de sincronización |
| `tests/e2e.test.js` | Integración HTTP de extremo a extremo |

Las pruebas usan un `dataDir` temporal y puertos efímeros, nunca el puerto 8443 de la
instancia real.

## Estado del proyecto

**Versión 1.0.0** — primera versión completa:

- Núcleo, criptografía, base de datos, almacenamiento y API: implementados.
- Panel web, sincronización automática y scripts de operación: implementados.
- Documentación: contrato, seguridad, API, despliegue y revisión de seguridad.
- Pruebas automatizadas con `node --test "tests/*.test.js"`.

La revisión independiente de seguridad de esta versión y sus hallazgos están en
`docs/REVISION-SEGURIDAD.md`.

## Documentación

| Documento | Contenido |
|---|---|
| [`docs/CONTRATO.md`](docs/CONTRATO.md) | Contrato técnico: arquitectura, esquema, endpoints y reglas |
| [`docs/SEGURIDAD.md`](docs/SEGURIDAD.md) | Modelo de amenazas, criptografía, controles, endurecimiento e incidentes |
| [`docs/API.md`](docs/API.md) | Referencia HTTP completa con ejemplos |
| [`docs/DESPLIEGUE.md`](docs/DESPLIEGUE.md) | Instalación, certificado, firewall, tareas programadas, respaldos |
| [`docs/MIGRACION-EQUIPO.md`](docs/MIGRACION-EQUIPO.md) | Mover la nube a otro equipo y dejar el anterior como cliente (incluye instalador USB) |
| [`docs/ACCESO-REMOTO.md`](docs/ACCESO-REMOTO.md) | Acceso remoto fuera de la LAN: Tailscale, Cloudflare Tunnel y certificados |
| [`docs/REVISION-SEGURIDAD.md`](docs/REVISION-SEGURIDAD.md) | Revisión independiente y estado de hallazgos |

## Seguridad en una frase

Cifrado en reposo y en tránsito, sesiones revocables, 2FA y auditoría verificable, pero
**sin E2EE**: proteja el equipo (BitLocker), la cuenta de Windows y la llave maestra, y
mantenga un respaldo cifrado con la frase de paso guardada por separado.

## Hoja de ruta

- Cifrado de extremo a extremo opcional por carpeta.
- Protección de la llave maestra con DPAPI/TPM, rotación en línea y anclaje externo de la
  auditoría.
- WebAuthn/passkeys, limitación general por IP y antivirus en subidas.
- Rotación de logs, cuotas de disco reales y alertas.
- Actualizaciones firmadas y migraciones de esquema.

Véase `docs/SEGURIDAD.md` §9 para el detalle de la hoja de ruta de seguridad.

## Licencia

Publicado bajo licencia **MIT**. Consulta [`LICENSE`](LICENSE).

## Seguridad y contribuciones

- Modelo de seguridad, limitaciones y buenas prácticas: [`docs/SEGURIDAD.md`](docs/SEGURIDAD.md) y
  [`SECURITY.md`](SECURITY.md).
- Revisión de seguridad de la versión 1.0: [`docs/REVISION-SEGURIDAD.md`](docs/REVISION-SEGURIDAD.md).
- Cómo contribuir: [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Cómo publicar el proyecto en GitHub: [`docs/PUBLICAR.md`](docs/PUBLICAR.md).

> Aviso: este proyecto no ha sido auditado para uso en producción crítica. No expongas el
> puerto 8443 directamente a Internet sin una VPN, un túnel autenticado o un proxy inverso
> endurecido.
