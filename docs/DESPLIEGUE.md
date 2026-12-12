# Guía de despliegue — Nube Privada

Guía operativa para instalar, actualizar, respaldar y migrar una instancia de
Nube Privada. Está escrita para **este equipo** (Windows 11 + PowerShell 5.1)
con una sección final de migración a un VPS Linux.

> El servidor todavía no está incluido en `package.json` como binario: siempre se
> ejecuta con la ruta completa de `node` (`<node>`) o con los scripts de
> `scripts\`, que la detectan por usted:
> `C:\Program Files\nodejs\node.exe`
>
> Los scripts siguen este orden de detección de Node:
> `NP_NODE` → ruta DSH por defecto → `Get-Command node`.

Contenido:

1. [Requisitos](#1-requisitos)
2. [Instalación en este equipo](#2-instalación-en-este-equipo)
3. [Confiar en el certificado](#3-confiar-en-el-certificado)
4. [Firewall](#4-firewall)
5. [Arranque, parada y tareas programadas](#5-arranque-parada-y-tareas-programadas)
6. [Panel web y agente de sincronización](#6-panel-web-y-agente-de-sincronización)
7. [Actualización](#7-actualización)
8. [Copias de seguridad y restauración](#8-copias-de-seguridad-y-restauración)
9. [Migración a un VPS Linux](#9-migración-a-un-vps-linux)
10. [Solución de problemas](#10-solución-de-problemas)

---

## 1. Requisitos

- Windows 11 y **PowerShell 5.1** (el `powershell.exe` clásico; no hay `pwsh`).
- **Node 24** (ruta indicada arriba). Compruebe con:

  ```powershell
  & "C:\Program Files\nodejs\node.exe" --version
  # v24.21.0
  ```

- **CERO dependencias npm**: no hace falta `npm`, `git`, `docker` ni `openssl`.
- Carpeta de datos fuera del repositorio:
  `%LOCALAPPDATA%\NubePrivada` (configurable con `NP_DATA_DIR`).
- Para **abrir el puerto en el firewall**: sesión de **administrador**. El resto
  de scripts (incluidas las tareas programadas) funcionan sin privilegios
  elevados.

Estructura de `dataDir` que crea `setup.ps1`:

```
%LOCALAPPDATA%\NubePrivada\
├── config.json          configuración del servidor
├── nube.db              base de datos SQLite (WAL)
├── keys\master.key      llave maestra (modo 0600)
├── certs\server.pfx     certificado + clave privada (servidor)
├── certs\server.pfx.pass frase de paso aleatoria del PFX
├── certs\server.crt     certificado público en PEM (CA de confianza)
├── blobs\               contenido cifrado (AES-256-GCM)
├── uploads\  tmp\       subidas reutilizables y temporales
├── logs\                registros del servidor
├── backups\             copias cifradas .npbackup
├── run\server.pid       PID del servidor
└── sync\                configuración, sesión, estado y log del agente
```

---

## 2. Instalación en este equipo

Ejecute desde la raíz del repositorio:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1
```

`setup.ps1` es **idempotente**: si algo ya existe lo respeta (salvo que se
indique `-Force` en los pasos que lo admiten). Hace:

1. Detecta Node.
2. Crea `dataDir` y sus subcarpetas.
3. Escribe `config.json` si falta:
   ```json
   {
     "instanceName": "Nube Privada",
     "host": "0.0.0.0",
     "port": 8443,
     "publicBaseUrl": "https://192.168.1.20:8443",
     "tls": { "enabled": true }
   }
   ```
   `publicBaseUrl` usa la IP de LAN detectada (`Get-NetIPAddress`) para que el
   panel, los enlaces compartidos y el agente usen una URL válida desde otros
   dispositivos.
4. Genera el certificado TLS (`make-cert.ps1`): PFX, frase de paso y
   `server.crt` en PEM.
5. Ejecuta `<node> server\cli.js init`.
6. Pide usuario administrador y contraseña (leída con
   `Read-Host -AsSecureString`, enviada por **stdin**; nunca por la línea de
   comandos) y ejecuta `create-user --admin`.
7. Abre el puerto en el firewall (perfil **Privado**) si hay permisos; si no,
   imprime el comando. Si la red está marcada como **Pública**, el puerto no
   será accesible desde otros equipos hasta cambiarla a Privada.
8. Muestra `<node> server\cli.js info` y las URLs.
9. Escribe también `<dataDir>\sync\config.json` (URL, `localDir`, `caFile`,
   exclusiones) si no existe.
10. Ofrece instalar las tareas programadas (se ejecutan como el usuario actual
    al iniciar sesión y **no requieren administrador**).

Opciones útiles:

```powershell
# dataDir y puerto alternativos, sin tocar firewall ni tareas
powershell ... -File scripts\setup.ps1 -DataDir D:\Nube -Port 9443 -SkipFirewall -SkipTask

# usuario administrador sin preguntar (la contraseña se pide igual, por consola)
powershell ... -File scripts\setup.ps1 -AdminUser ana
```

Compruebe el resultado:

```powershell
& "C:\Program Files\nodejs\node.exe" server\cli.js info
```

### Certificado: qué genera `make-cert.ps1`

- `server.pfx` — certificado + clave privada para el servidor HTTPS.
- `server.pfx.pass` — frase de paso aleatoria del PFX (archivo restringido;
  no se muestra en pantalla).
- `server.crt` — certificado público en PEM; es la CA de confianza de los
  clientes y del agente de sincronización (`caFile`).
- RSA 3072, SHA256, validez **3 años**.
- SAN: `localhost`, `127.0.0.1`, nombre del equipo, IP de LAN detectada y los
  nombres/IP adicionales indicados con `-ExtraDnsName` / `-ExtraIpAddress`
  (por ejemplo el nombre y la IP `100.x` de un tailnet de Tailscale).
- `BasicConstraints CA=TRUE` (con uso de clave de firma de certificados):
  iOS y macOS exigen que el certificado sea una CA para poder confiar en él
  como autoridad raíz; Windows y Android lo aceptan igual. También incluye
  EKU de autenticación de servidor y SAN con los nombres usados por los
  clientes.
- Es idempotente: si ya existen los tres archivos no hace nada; use `-Force`
  para regenerarlo (después hay que volver a importar el nuevo `server.crt`).

---

## 3. Confiar en el certificado

El servidor usa un certificado **autofirmado**. Para que el navegador y el
agente de sincronización acepten `https://…:8443` sin advertencias hay que
importar `server.crt` como entidad de certificación raíz de confianza.

En **este equipo** (usuario actual, no hace falta administrador):

```powershell
Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" `
    -CertStoreLocation "Cert:\CurrentUser\Root"
```

Para **todos los usuarios del equipo** (requiere administrador):

```powershell
Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" `
    -CertStoreLocation "Cert:\LocalMachine\Root"
```

En **otros dispositivos** de la red: copie `server.crt` (nunca el `.pfx` ni la
frase de paso) y ejecute el mismo `Import-Certificate` en el almacén del
usuario actual.

El agente de sincronización **no necesita** la importación si su
`config.json` incluye `caFile` apuntando a `server.crt` (es su CA dedicada).
La importación en el almacén es necesaria sobre todo para el navegador.

Comprobación rápida:

```powershell
& "C:\Program Files\nodejs\node.exe" --test tests/sync.test.js
# además, en el navegador: https://localhost:8443/ sin advertencia
```

> Importar el certificado también sirve para el **autoalojamiento** en una LAN
> de confianza. En Internet, use un certificado real (sección 9).

---

## 4. Firewall

`setup.ps1` intenta crear la regla si se ejecuta como administrador. La regla se
crea para el perfil **Privado** (red doméstica/de confianza): no se abre en
redes Públicas. Si no hay permisos, abra PowerShell **como administrador** y
ejecute (puerto 8443 por defecto):

```powershell
New-NetFirewallRule -DisplayName "Nube Privada (TCP 8443)" `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 -Profile Private
```

> **Importante:** si tu red está marcada como **Pública** en Windows, la regla
> del perfil Privado no aplica y el puerto no será accesible desde otros
> equipos. Cambia la red a Privada en *Configuración → Red e Internet →
> Propiedades de la red → Tipo de perfil de red: Privada*, o crea una regla
> explícita para el perfil Público **solo si confías plenamente en esa red**.

Para comprobar o eliminar la regla:

```powershell
Get-NetFirewallRule -DisplayName "Nube Privada (TCP 8443)"
Remove-NetFirewallRule -DisplayName "Nube Privada (TCP 8443)"
```

Si el equipo está detrás de un router, además hay que redirigir el puerto TCP
8443 hacia este equipo (NAT) para acceder desde fuera de la LAN. La forma
recomendada de exponerlo a Internet es un proxy inverso con certificado real
(sección 9), no abrir el 8443 directamente.

---

## 5. Arranque, parada y tareas programadas

Manual:

```powershell
# arranca en segundo plano (ventana oculta), guarda el PID y espera /api/health
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1

# estado de salud (JSON; código 0 = sano)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\healthcheck.ps1

# detiene solo el proceso verificado como node
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
```

- `run\server.pid` guarda el PID; `start.ps1` no arranca un segundo servidor si
  ya hay uno vivo o si `/api/health` responde.
- `stop.ps1` comprueba que el PID corresponde a un proceso `node` antes de
  matarlo; si el PID es de otro programa, no lo toca.
- La salida del servidor se guarda en `logs\server.out.log` y
  `logs\server.err.log`; `start.ps1` muestra las últimas líneas si falla el
  arranque.

### Tareas programadas

```powershell
# instala las dos tareas (no requieren administrador)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1

# solo una de ellas
powershell ... -File scripts\install-task.ps1 -OnlyAgent
powershell ... -File scripts\install-task.ps1 -OnlyServer

# las quita
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall-task.ps1
```

| Tarea | Cuándo | Cuenta | Permisos | Script |
|---|---|---|---|---|
| `NubePrivada-Server` | al iniciar sesión del usuario | usuario actual | `RunLevel Limited` | `start.ps1` |
| `NubePrivada-SyncAgent` | al iniciar sesión del usuario | usuario actual | `RunLevel Limited` | `agent.ps1` |

El servidor se registra con `-WindowStyle Hidden`; el agente se lanza con
`scripts\agent-hidden.vbs` mediante `wscript.exe` (sin ninguna ventana) y con
un retardo de 45 s tras el inicio de sesión, para que la red/Tailscale y el DNS
estén listos antes de resolver el nombre del servidor. Ambas tareas usan
argumentos explícitos (`-DataDir`), no dependen del directorio de trabajo y
**ninguna requiere administrador**.

La tarea del servidor **se repite cada 5 minutos** como vigilante: si el
servidor no responde, lo vuelve a arrancar (con 20 s de retardo tras el inicio
de sesión y hasta 3 reintentos si el arranque falla). Cada intento queda en
`<dataDir>\logs\start.log`, lo que permite diagnosticar por qué falló.

**Por qué el servidor no corre como SYSTEM/servicio:** `make-cert.ps1` crea
`keys\master.key`, `certs\server.pfx` y `certs\server.pfx.pass` con permisos del
usuario que hizo la instalación; una cuenta SYSTEM no podría leerlos sin abrir
ACLs peligrosamente. Por eso el servidor arranca con la sesión del usuario.

**Consecuencia:** el servidor solo está activo mientras haya una sesión abierta
del usuario; al cerrar sesión se detiene. Para arranque sin sesión haría falta
una opción avanzada (servicio con una cuenta dedicada y ACLs explícitas sobre
`keys\` y `certs\`, además de ejecutar la instalación con esa cuenta); **no se
implementa por defecto**.

---

## 6. Panel web y agente de sincronización

1. Arranque el servidor (sección 5).
2. Abra `https://localhost:8443/` y entre con el usuario administrador que creó
   `setup.ps1`.
3. Cree usuarios desde el panel de administración (`/api/admin/users`).
4. Configure el agente de sync en cada equipo:

   ```powershell
   # 1) confiar en el certificado (sección 3)
   # 2) iniciar sesión (pide usuario, contraseña y 2FA opcional)
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\agent.ps1
   ```

   El lanzador `scripts\agent.ps1` ejecuta `sync\sync-agent.js watch`. Para el
   primer login y para una pasada manual:

   ```powershell
   <node> sync\sync-agent.js login
   <node> sync\sync-agent.js sync
   <node> sync\sync-agent.js status
   ```

5. Instale la tarea `NubePrivada-SyncAgent` para que el agente arranque solo al
   iniciar sesión (sección 5).

Detalles del agente (configuración, conflictos, códigos de salida,
exclusiones): [sync/README.md](../sync/README.md).

---

## 7. Actualización

El código se actualiza reemplazando el contenido del repositorio (no hay git ni
npm). Procedimiento seguro:

```powershell
# 1. parar el servidor y el agente
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
# (detenga también la tarea NubePrivada-SyncAgent o cierre el watch)

# 2. respaldo cifrado ANTES de tocar nada
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1

# 3. copiar los archivos nuevos del proyecto (mismo repositorio)

# 4. volver a ejecutar setup (idempotente: respeta dataDir, config y usuario)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1

# 5. arrancar y comprobar
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\healthcheck.ps1
```

- Los datos y secretos **no** están en el repositorio: nunca se pierden al
  actualizar el código.
- `server\cli.js init` es idempotente y aplica el esquema de la base de datos
  (`settings.schema_version`); ejecútelo tras cada actualización.
- Valide el código con las pruebas antes de dar el cambio por bueno:
  ```powershell
  <node> --test "tests/*.test.js"
  ```
  (En Node 24 la forma correcta es con comodín; `--test tests/` no funciona.)
- Si algo falla, restaure el respaldo (sección 8) o vuelva a la copia anterior
  del código.

---

## 8. Copias de seguridad y restauración

### Crear un respaldo

```powershell
# respaldo local en <dataDir>\backups + rotación de los 7 más recientes
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1

# además, copia a OneDrive / disco externo
powershell ... -File scripts\backup.ps1 -Destino "$env:USERPROFILE\OneDrive\CopiasNube"

# conservar 10 en vez de 7
powershell ... -File scripts\backup.ps1 -Keep 10
```

`backup.ps1` llama internamente a:

```
<node> server\cli.js backup --out <dataDir>\backups\nube-YYYYMMDD-HHmmss.npbackup
```

La **frase de paso** se pide por consola (sin eco, dos veces) y se envía por
**stdin**; nunca se pasa por la línea de comandos ni queda en el historial.
El archivo `.npbackup` está **cifrado**: sin la frase de paso no se puede
restaurar. Guárdela en un lugar seguro (por ejemplo, un gestor de contraseñas).

Programe el respaldo diario con `scripts\programar-backup.ps1`: pide la frase
de paso **una sola vez**, la guarda cifrada con DPAPI (solo la puede descifrar
el usuario de Windows que la creó), hace un respaldo inmediato, lo verifica
descifrándolo y registra la tarea diaria `NubePrivada-Backup` (no requiere
administrador). Si no se indica `-Destino`, usa la primera carpeta de OneDrive
del usuario con la subcarpeta `CopiasNube`.

```powershell
# configuración completa (pregunta la frase dos veces) + primer respaldo + tarea
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\programar-backup.ps1

# opciones
powershell ... -File scripts\programar-backup.ps1 -Destino "D:\Copias" -At "02:00" -Keep 10
powershell ... -File scripts\programar-backup.ps1 -NoTask       # sin programar la tarea
powershell ... -File scripts\programar-backup.ps1 -Uninstall      # quitar la tarea
powershell ... -File scripts\programar-backup.ps1 -RegisterOnly   # solo (re)instalar la tarea
```

- Los respaldos se guardan en `<dataDir>\backups` y se copian al destino; se
  conservan los `-Keep` más recientes en ambos lados (rotación).
- Cada ejecución deja registro en `<dataDir>\backups\backup.log`.
- La frase de paso se guarda en `<dataDir>\backups\backup-pass.dpapi` (cifrada
  con DPAPI; la carpeta `backups` no entra en los respaldos).
- **No** programe `backup.ps1` directamente en el Programador de tareas: pide
  la frase por consola y una tarea desatendida no puede responderla.

### Restaurar

Detenga el servidor antes de restaurar. `restore` lee la frase de paso por
**stdin**:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1

# la contraseña se teclea sin eco y se envía por stdin; admite --data-dir
<frase> | <node> server\cli.js restore --in "$env:LOCALAPPDATA\NubePrivada\backups\nube-20261201-020000.npbackup"
```

Con PowerShell:

```powershell
$frase = Read-Host -Prompt 'Frase de paso' -AsSecureString
$bstr  = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($frase)
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
$plain | & "<node>" server\cli.js restore --in "<archivo.npbackup>"
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
$plain = $null
```

Después de restaurar:

```powershell
& "<node>" server\cli.js audit-verify    # la cadena de auditoría debe estar ok
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1
```

**Aviso:** restaurar sustituye la base de datos y los blobs de la instancia
actual. Si tiene dudas, haga un respaldo antes de restaurar y restaure en un
`dataDir` de pruebas primero (`--data-dir`).

---

## 9. Migración a un VPS Linux

Objetivo: dejar de depender del equipo Windows y servir con un certificado TLS
real. El código es el mismo (Node 24, ESM, cero dependencias). Solo cambian el
sistema operativo, las rutas y el certificado.

### 9.1 Preparar el servidor Linux

```bash
# Debian/Ubuntu de ejemplo; instale Node 24 desde el paquete oficial
sudo apt update && sudo apt install -y curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version    # v24.x

# usuario y carpetas
sudo useradd --system --home /var/lib/nube-privada --shell /usr/sbin/nologin nube
sudo mkdir -p /opt/nube-privada /var/lib/nube-privada
sudo chown -R nube:nube /opt/nube-privada /var/lib/nube-privada

# copie el código (sin dataDir, sin secretos) a /opt/nube-privada
# copie los DATOS desde el respaldo (recomendado: restore, no copia de archivos)
scp -r ./server ./public ./sync ./scripts ./package.json usuario@vps:/tmp/nube-privada/
sudo cp -r /tmp/nube-privada/* /opt/nube-privada/
sudo chown -R nube:nube /opt/nube-privada
```

### 9.2 Configurar la instancia

El servidor lee `config.json` de `NP_DATA_DIR` y las variables `NP_*`. Como en
Linux habrá un proxy inverso con cifrado real, el servidor puede escuchar en
HTTP local:

```bash
sudo -u nube env NP_DATA_DIR=/var/lib/nube-privada \
  node /opt/nube-privada/server/cli.js init

# crear el administrador (la contraseña se teclea: nunca en el historial)
sudo -u nube env NP_DATA_DIR=/var/lib/nube-privada \
  node /opt/nube-privada/server/cli.js create-user --username ana --admin
```

`/var/lib/nube-privada/config.json`:

```json
{
  "instanceName": "Nube Privada",
  "host": "127.0.0.1",
  "port": 8443,
  "publicBaseUrl": "https://nube.example.com",
  "trustProxy": true,
  "tls": { "enabled": false }
}
```

Variables de entorno equivalentes (útiles si prefiere no editar el JSON):
`NP_DATA_DIR`, `NP_PORT`, `NP_HOST`, `NP_PUBLIC_URL`, `NP_TLS=0`.

> El agente de sincronización usa `serverUrl` y `caFile` de su
> `config.json`; en Linux, con un certificado real, `caFile` puede ser `null`
> (CA del sistema) y `serverUrl` la URL pública.

### 9.3 Servicio systemd

`/etc/systemd/system/nube-privada.service`:

```ini
[Unit]
Description=Nube Privada
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nube
Group=nube
WorkingDirectory=/opt/nube-privada
ExecStart=/usr/bin/node /opt/nube-privada/server/index.js
Environment=NP_DATA_DIR=/var/lib/nube-privada
Environment=NP_PORT=8443
Environment=NP_HOST=127.0.0.1
Environment=NP_PUBLIC_URL=https://nube.example.com
Environment=NP_TLS=0
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/nube-privada

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nube-privada
sudo systemctl status nube-privada
curl -fsS http://127.0.0.1:8443/api/health
```

### 9.4 Caddy (recomendado) o Nginx con certificado real

**Caddy** obtiene y renueva el certificado automáticamente:

```
nube.example.com {
    encode zstd gzip
    request_body {
        max_size 0
    }
    reverse_proxy 127.0.0.1:8443
}
```

**Nginx** (certificado obtenido con certbot):

```nginx
server {
    listen 443 ssl http2;
    server_name nube.example.com;

    ssl_certificate     /etc/letsencrypt/live/nube.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/nube.example.com/privkey.pem;

    client_max_body_size 0;          # las subidas van por trozos de 1 MiB
    proxy_request_buffering off;

    location / {
        proxy_pass            http://127.0.0.1:8443;
        proxy_http_version    1.1;
        proxy_set_header      Host              $host;
        proxy_set_header      X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header      X-Forwarded-Proto https;
        proxy_read_timeout    3600s;
    }
}
```

Firewall del VPS (solo 22, 80 y 443):

```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

### 9.5 Migrar los datos

En el equipo Windows, con el servidor detenido:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1
```

Copie el `.npbackup` al VPS (scp/SFTP) y restáurelo allí **sin servidor en
ejecución**:

```bash
sudo systemctl stop nube-privada
sudo -u nube env NP_DATA_DIR=/var/lib/nube-privada \
  node /opt/nube-privada/server/cli.js restore --in /tmp/nube-20261201-020000.npbackup
# la frase de paso se teclea por stdin (redirigida)
sudo -u nube env NP_DATA_DIR=/var/lib/nube-privada \
  node /opt/nube-privada/server/cli.js audit-verify
sudo systemctl start nube-privada
```

Después, en cada equipo cliente: actualice `sync\config.json` con la nueva
`serverUrl` (`https://nube.example.com`, sin puerto) y `caFile: null` para usar
las CA del sistema; vuelva a ejecutar `sync-agent.js login` y `sync`.

### 9.6 Copias de seguridad en Linux

```bash
# diario a las 02:00 con cron
sudo -u nube crontab -e
0 2 * * * NP_DATA_DIR=/var/lib/nube-privada /usr/bin/node /opt/nube-privada/server/cli.js backup --out /var/lib/nube-privada/backups/nube-$(date +\%Y\%m\%d-\%H\%M\%S).npbackup < /etc/nube-privada/frase-de-paso
```

Guarde la frase de paso en un archivo con permisos `0600` o, mejor, use un
gestor de secretos; el respaldo está cifrado.

---

## 10. Solución de problemas

### El puerto 8443 está ocupado / `EADDRINUSE`

```powershell
Get-NetTCPConnection -LocalPort 8443 -ErrorAction SilentlyContinue |
    Select-Object LocalAddress, LocalPort, State, OwningProcess
Get-Process -Id <pid>
```

Opciones: detener el proceso que ocupa el puerto, o cambiar el puerto en
`<dataDir>\config.json` (`port`) y en `publicBaseUrl`, usando además
`start.ps1`/`healthcheck.ps1` (leen el puerto de la configuración). Si el puerto
está reservado por Hyper-V/WSL, use otro (por ejemplo 9443).

### El navegador avisa de que el certificado no es de confianza

- Importe `server.crt` en **Entidades de certificación raíz de confianza** del
  usuario actual (sección 3) y reinicie el navegador.
- Compruebe que la URL que usa el navegador coincide con un nombre/IP del SAN
  (`localhost`, `127.0.0.1`, nombre del equipo, IP de LAN). Si cambió la IP de
  la LAN, regenere el certificado con `make-cert.ps1 -Force` y vuelva a
  importar `server.crt`.
- `server.crt` debe corresponder al `server.pfx` actual: no mezcle archivos de
  instalaciones anteriores.

### El agente de sync no sube archivos

1. `sync-agent.js status`: ¿hay sesión? ¿caducó el token? → `login`.
2. `sync-agent.js sync --verbose`: revise los errores y `sync.log`.
3. ¿El archivo está excluido? (`.tmp`, `~$*`, `node_modules`, …).
4. ¿El archivo está bloqueado por otra aplicación (Word/Excel)? Ciérrelo.
5. ¿Cuota excedida? `QUOTA_EXCEEDED` en el registro/panel → el administrador
   debe ampliar la cuota (`PATCH /api/admin/users/:id`).
6. ¿Conflicto repetido? Aparecerán copias `(conflicto …)`; decida cuál
   conservar y borre la otra.
7. `AGENTE_EN_EJECUCION`: ya hay un `watch` en marcha (por ejemplo la tarea
   programada). Deténgala o borre `agent.lock` **solo si el PID ya no existe**.

### Error de certificado en el agente

- `DEPTH_ZERO_SELF_SIGNED_CERT`: `caFile` no apunta a `server.crt` o el archivo
  es de otra instancia. Corrija `caFile` en `<dataDir>\sync\config.json`.
- `CERTIFICADO_NO_ENCONTRADO`: ejecute `scripts\make-cert.ps1`.
- En producción **no use** `--insecure`; solo está para pruebas.

### El servidor no arranca (`start.ps1` muestra las últimas líneas de log)

- Revise `logs\server.err.log` y `logs\app.log`.
- ¿`server\index.js` existe? ¿`config.json` es JSON válido (sin BOM)?
- ¿La llave maestra existe (`keys\master.key`)? Ejecute `cli.js init`.
- ¿`server.pfx` y `server.pfx.pass` coinciden? Regenere con
  `make-cert.ps1 -Force` y reinicie.

### Disco lleno

- El servidor necesita espacio para blobs cifrados, versiones, subidas
  temporales y la base de datos.
- Libere espacio: papelera (`POST /api/trash/empty` desde el panel), versiones
  antiguas (retención `versionRetention`), `uploads\` obsoletos y respaldos
  viejos de `backups\`.
- Mueva `dataDir` a otra unidad: `-DataDir` en los scripts o `NP_DATA_DIR`, y
  actualice las tareas programadas con el nuevo `-DataDir`.
- Compruebe con:
  ```powershell
  Get-PSDrive -PSProvider FileSystem | Select-Object Name, Used, Free
  ```

### Restauración que falla por la frase de paso

- La frase debe ser **exactamente** la del respaldo (distingue mayúsculas,
  espacios y símbolos).
- Un `.npbackup` de otra instancia no se puede restaurar en una con distinta
  llave maestra.
- Verifique el archivo (tamaño, fecha) y pruebe a restaurar en un `dataDir`
  temporal con `--data-dir`.
