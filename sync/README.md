# Agente de sincronización de Nube Privada

Agente local que mantiene una carpeta del equipo sincronizada con el servidor
de Nube Privada. Node 24 puro, **cero dependencias npm**, HTTPS con
verificación de certificado y token revocable.

```
sync/
├── sync-agent.js   motor + CLI (login, sync, watch, status, logout)
└── README.md       este documento
```

---

## 1. Requisitos

- Node 24 (en este equipo:
  `C:\Program Files\nodejs\node.exe`).
- Una instancia de Nube Privada funcionando (`https://<equipo>:8443`).
- El certificado público del servidor: `<dataDir>\certs\server.crt`.
  Lo genera `scripts\make-cert.ps1` (o `scripts\setup.ps1`).

Todas las rutas de datos viven en `dataDir`, nunca dentro del repositorio:

| Ruta | Contenido |
|---|---|
| `<dataDir>\sync\config.json` | configuración (sin secretos) |
| `<dataDir>\sync\session.json` | token Bearer + caducidad + usuario (modo 0600) |
| `<dataDir>\sync\state.json` | cursor de cambios y mapa de archivos sincronizados |
| `<dataDir>\sync\agent.lock` | bloqueo de instancia única (PID) |
| `<dataDir>\sync\sync.log` | registro rotativo (5 MB × 3) |

`dataDir` por defecto: `%LOCALAPPDATA%\NubePrivada`. Se puede cambiar con
`--data-dir` o la variable `NP_DATA_DIR` (igual que el servidor).

---

## 2. Instalación rápida (Windows)

1. Ejecute `scripts\setup.ps1` (crea `dataDir`, certificado y el archivo de
   configuración del agente si no existe).
2. Importe el certificado para que el equipo confíe en él:

   ```powershell
   Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" `
       -CertStoreLocation "Cert:\CurrentUser\Root"
   ```

3. Inicie sesión (pide usuario, contraseña sin eco y, si aplica, código 2FA):

   ```powershell
   <node> sync\sync-agent.js login
   ```

4. Primera sincronización y comprobación:

   ```powershell
   <node> sync\sync-agent.js sync
   ```

5. Modo continuo (o instálelo como tarea con `scripts\install-task.ps1`):

   ```powershell
   <node> sync\sync-agent.js watch
   ```

En Windows puede usar `scripts\agent.ps1` como lanzador del modo `watch` (es
el que usa la tarea programada `NubePrivada-SyncAgent`, con ventana oculta).

---

## 3. Configuración

Archivo: `<dataDir>\sync\config.json` (o `--config <ruta>` /
`NP_SYNC_CONFIG`). Lo escribe `login` si no existe.

```json
{
  "serverUrl": "https://192.168.1.20:8443",
  "localDir": "C:\\Users\\TuUsuario\\NubePrivada",
  "deviceName": "MI-LAPTOP",
  "excludes": ["*.bak", "Carpeta temporal"],
  "caFile": "C:\\Users\\TuUsuario\\AppData\\Local\\NubePrivada\\certs\\server.crt",
  "intervalSec": 60
}
```

| Campo | Descripción |
|---|---|
| `serverUrl` | URL base del servidor (`https://host:puerto`, sin `/` final). |
| `localDir` | carpeta local sincronizada; se crea si no existe. |
| `deviceName` | nombre del equipo que aparece en las copias de conflicto. |
| `excludes` | patrones **adicionales**; se suman a las exclusiones por defecto. |
| `caFile` | CA del servidor. En `https:` si falta se usa `<dataDir>\certs\server.crt`; si no existe, se usan las CA del sistema. En `http:` no se usa. |
| `intervalSec` | sondeo de respaldo cuando `fs.watch` no está disponible (defecto 60 s). |

Exclusiones por defecto (comparación por segmento de ruta, sin distinguir
mayúsculas): `.np-tmp`, `*.np-tmp`, `~$*`, `*.tmp`, `*.part`, `desktop.ini`,
`.DS_Store`, `thumbs.db`, `.git`, `node_modules`, `$RECYCLE.BIN`,
`System Volume Information`.

> `http://` se acepta **solo para pruebas locales** (el servidor de las
> pruebas unitarias). En producción use `https://` + `caFile`. El flag
> `--insecure` desactiva la validación TLS y está documentado como
> exclusivamente para pruebas: nunca lo use en un equipo real.

---

## 4. Comandos

```
node sync/sync-agent.js login    inicia sesión y guarda un token revocable
node sync/sync-agent.js sync     una pasada de sincronización
node sync/sync-agent.js watch    vigilancia continua (recomendado en la tarea programada)
node sync/sync-agent.js status   estado local (no usa la red)
node sync/sync-agent.js logout   revoca el token en el servidor y borra la sesión local
node sync/sync-agent.js help
```

Flags:

| Flag | Efecto |
|---|---|
| `--config <ruta>` | configuración alternativa. |
| `--data-dir <dir>` | `dataDir` alternativo. |
| `--once` | alias de `sync` (una sola pasada aunque se use con `watch`). |
| `--verbose` | registro detallado (nunca muestra tokens ni contraseñas). |
| `--dry-run` | simula la pasada: no sube, no descarga, no borra ni guarda estado. |
| `--insecure` | **solo pruebas**: no valida el certificado TLS. |

Códigos de salida:

| Código | Significado |
|---|---|
| 0 | correcto |
| 1 | error interno o el servidor devolvió un error |
| 2 | configuración inválida (URL, `caFile` ilegible, JSON mal formado) |
| 3 | sin sesión o sesión caducada → ejecute `login` |
| 4 | pasada completada con errores parciales (se reintentará lo pendiente) |
| 5 | uso incorrecto del CLI |

`login` pide la contraseña por consola sin eco y, si el servidor responde
`2FA_REQUIRED`, el código TOTP. **Nunca se guarda la contraseña**: solo el
token Bearer en `session.json` (modo 0600).

---

## 5. Qué hace una pasada (`sync`)

1. **Cambios remotos**: `GET /api/sync/changes?since=<cursor>` en bucle hasta
   `hasMore=false`; avanza y persiste `cursor`.
2. **Carpetas primero**: aplica los `upsert` de carpeta ordenados por
   dependencia y reconstruye rutas con el mapa `folderId → ruta`.
3. **Descargas**: para cada archivo remoto con `(fileId, version)` no aplicado
   o contenido local distinto, descarga a `.np-tmp`, verifica `sha256`
   (cabecera `X-NP-SHA256` o `sha256` del cambio) y hace `rename` atómico.
4. **Conflictos**: si el archivo local cambió respecto al estado, se renombra a
   `nombre (conflicto <equipo> YYYY-MM-DD HH-mm).ext`, se sube como archivo
   nuevo y se descarga la versión remota en la ruta canónica. Si el conflicto
   aparece al subir (`409 CONFLICT`), se conserva la copia local fechada, se
   sube como archivo nuevo y se recupera la versión del servidor.
5. **Subidas**: recorre el árbol local; archivos nuevos o con
   `size`/`mtimeMs`/`sha256` distintos → `init` (con `fileId` y `baseVersion`
   si ya existía), `PUT` de trozos de 1 MiB con reintentos y backoff
   exponencial (250 ms, 1 s, 4 s) y `complete` con `sha256`.
6. **Carpetas nuevas**: `POST /api/files/folders` para cada carpeta local que
   falte en el servidor.
7. **Borrados**: archivo en el estado que ya no existe localmente →
   `DELETE /api/files/:id` (va a la papelera del servidor). Carpeta borrada en
   el servidor → se elimina la local solo si no tenía cambios; si los tenía se
   mueve a `_conflictos/`.

Una segunda pasada sin cambios no realiza ninguna operación (idempotencia).

### `watch`

`fs.watch(localDir, { recursive: true })` con *debounce* de 1,5 s, un escaneo
completo cada 5 minutos y cierre limpio con `Ctrl+C` (SIGINT). Si el sistema
no soporta `fs.watch` recursivo, cae a sondeo cada `intervalSec`.

### Robustez

- **Instancia única**: `agent.lock` con PID; detecta bloqueos obsoletos (PID
  muerto) y los reemplaza. Si hay otro agente vivo, aborta con un mensaje
  claro.
- **Límite de errores**: la pasada se aborta tras 20 errores para no machacar
  un servidor caído; el estado se guarda y el cursor no avanza, de modo que
  los cambios pendientes se reintentan.
- **Registro rotativo** `sync.log` (5 MB × 3) sin tokens ni contraseñas.
- **Rutas seguras**: estado siempre con `/`; se rechazan rutas con `..`,
  absolutas o con separadores en nombres venidos del servidor.

---

## 6. Probar el agente

```powershell
<node> --test tests/sync.test.js
```

La prueba levanta un servidor HTTP de prueba en un puerto efímero, con todos
los endpoints del contrato, y cubre: subida nueva, subida por trozos, nueva
versión, descarga remota, borrado local → `DELETE` remoto, conflicto
simultáneo, exclusiones, avance del `cursor`, idempotencia, `--dry-run`, que
el token no aparezca en el registro y que los `.ps1` pasen el parser de
PowerShell 5.1. No toca la red real, no usa el puerto 8443 y limpia sus
temporales.

---

## 7. Problemas frecuentes

| Síntoma | Causa probable | Solución |
|---|---|---|
| `SIN_SESION` / código 3 | no se hizo `login` o caducó el token | `sync-agent.js login` |
| `DEPTH_ZERO_SELF_SIGNED_CERT` | el equipo no confía en `server.crt` | importe `server.crt` como CA (`caFile`) y en el almacén del usuario |
| `CERTIFICADO_NO_ENCONTRADO` | `caFile` apunta a un archivo que no existe | ejecute `scripts\make-cert.ps1` o corrija `caFile` |
| `AGENTE_EN_EJECUCION` | ya hay un `watch` activo | deténgalo (Programador de tareas) o borre `agent.lock` si el PID ya no existe |
| `DEMASIADOS_ERRORES` | servidor caído/red intermitente | revise el servidor y `sync.log`; se reintenta en la siguiente pasada |
| aparecen archivos `(conflicto ...)` | el mismo archivo cambió en dos equipos | revise el contenido, una copia es la local y la otra la remota |
| `sync` no sube nada | exclusión, archivo bloqueado o > cuota | revise `status`, las exclusiones y el panel web |
