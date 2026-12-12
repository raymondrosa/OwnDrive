# Migrar la nube a otro equipo Windows y dejar el actual como cliente

Procedimiento para mover **esta instancia** (datos, usuarios, llave maestra y
historial) a otra computadora de la casa, y dejar la laptop actual como
**cliente** (navegador y agente de sincronización).

Resultado esperado:

```
  Desktop de la casa (servidor)          Laptop (cliente)
  ┌──────────────────────────┐          ┌──────────────────────────┐
  │ Nube Privada             │◄────────►│ navegador https://…:8443 │
  │ %LOCALAPPDATA%\NubePrivada│          │ agente sync + carpeta    │
  │ tarea NubePrivada-Server │          │ tarea …-SyncAgent        │
  └──────────────────────────┘          └──────────────────────────┘
                 ▲
                 │  (otros equipos de la casa, si los hay)
```

Idea clave: **una sola instancia viva a la vez**. Mientras el servidor nuevo
no esté verificado, la laptop conserva su copia de datos; después la laptop ya
no debe volver a arrancar el servidor.

Rutas de referencia:

- Proyecto (código): `<carpeta-del-proyecto>` (en la laptop, por ejemplo
  `C:\Users\TuUsuario\OneDrive\Documents\NubePrivadaHarness`).
- Datos: `%LOCALAPPDATA%\NubePrivada`.
- Carpeta sincronizada de la laptop: `%USERPROFILE%\NubePrivada`.

---

## 0. Requisitos en el equipo destino

- Windows 11 y **PowerShell 5.1** (`powershell.exe`).
- **Node.js 24** (o ≥ 22.5, por `node:sqlite`). Comprobar con `node --version`.
  No hace falta npm.
- Una copia de la carpeta del proyecto (USB, carpeta compartida o OneDrive).
- Sesión con permisos de **administrador** una vez, para la regla de firewall
  y para marcar la red como Privada.
- La red de la casa conviene marcarla como **Privada** (hoy la Wi-Fi de la
  laptop aparece como **Pública**): *Configuración → Red e Internet →
  Propiedades de la red → Tipo de perfil de red: Privada*. Si no, la regla
  de firewall del perfil Privado no aplica y los demás equipos no conectan.

> **Nota sobre Node:** en el equipo destino, tras instalar Node 24, `node`
> queda en el PATH y los comandos de esta guía funcionan tal cual. En la
> laptop actual **no está en el PATH**: use la ruta completa
> `C:\Program Files\nodejs\node.exe`
> en lugar de `node` (por ejemplo:
> `& "C:\Program Files\nodejs\node.exe" sync\sync-agent.js sync`).

---

## 1. En la laptop: sincronizar y respaldar

Primero asegurar que todo lo local está en el servidor y luego crear el respaldo
cifrado que se llevará al equipo destino.

```powershell
# 1) una última pasada de sincronización (para que el respaldo tenga todo)
node sync\sync-agent.js sync

# 2) detener el servidor y el agente
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
Stop-ScheduledTask -TaskName 'NubePrivada-SyncAgent' -ErrorAction SilentlyContinue

# 3) respaldo cifrado (pide una frase de paso DOS veces; mínimo 12 caracteres)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1 -Destino "<carpeta de destino>"
```

- Guarde la **frase de paso por separado** (gestor de contraseñas). Sin ella el
  `.npbackup` es irrecuperable.
- El respaldo incluye la llave maestra, los blobs cifrados, la base SQLite, los
  usuarios, las versiones, la papelera, los enlaces, la auditoría, la
  configuración y los certificados de la instancia.
- Copie al equipo destino: la carpeta del proyecto y el archivo `.npbackup`.

Después de esto, **no** vuelva a arrancar el servidor en la laptop hasta haber
verificado el nuevo (o hasta hacer rollback).

---

## 2. En el equipo destino: restaurar y arrancar

Ejecute en la carpeta del proyecto, con PowerShell 5.1.

```powershell
# 1) comprobar Node
node --version    # v24.x

# 2) verificar el respaldo (no escribe nada; pide la frase de paso)
node server\cli.js restore --in "<ruta>\nube-YYYYMMDD-HHmmss.npbackup" --check

# 3) restaurar en un dataDir vacío
node server\cli.js restore --in "<ruta>\nube-YYYYMMDD-HHmmss.npbackup" --data-dir "$env:LOCALAPPDATA\NubePrivada"
```

Si `%LOCALAPPDATA%\NubePrivada` ya existiera con datos (por ejemplo de una
instalación previa), muévala antes a `NubePrivada.viejo` y restaure en limpio.
`--force` sobrescribe, pero no borra archivos sobrantes.

El respaldo trae los datos y la configuración de la **laptop**, así que hay que
ajustar dos cosas en el equipo nuevo:

```powershell
# 4) certificado TLS propio de ESTE equipo (nombre + IPs actuales)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-cert.ps1 -DataDir "$env:LOCALAPPDATA\NubePrivada" -Force

# 5) confiar en el certificado en este equipo (lo necesita el health check al arrancar)
Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" -CertStoreLocation Cert:\CurrentUser\Root
```

6. Edite `%LOCALAPPDATA%\NubePrivada\config.json` y ponga la URL de este equipo
   (por **nombre**, no por IP: el nombre no cambia aunque cambie la IP):

```json
{
  "instanceName": "Nube Privada",
  "host": "0.0.0.0",
  "port": 8443,
  "publicBaseUrl": "https://<NOMBRE-DESTINO>:8443",
  "tls": { "enabled": true }
}
```

`<NOMBRE-DESTINO>` es lo que devuelve `hostname` / `$env:COMPUTERNAME`.
También puede borrar la carpeta `%LOCALAPPDATA%\NubePrivada\sync` restaurada:
pertenece al agente de la laptop y el servidor no la usa.

7. Verificar la integridad, arrancar y probar:

```powershell
node server\cli.js audit-verify          # debe responder que la cadena está íntegra
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1
```

Abra `https://<NOMBRE-DESTINO>:8443` en el equipo destino y confirme que entran
los usuarios, los archivos y el historial.

8. Firewall y arranque automático (abrir PowerShell **como administrador**):

```powershell
# marcar la red de la casa como Privada (si aún es Pública)
Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Private

# regla de entrada para el 8443
New-NetFirewallRule -DisplayName "Nube Privada (TCP 8443)" `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 -Profile Private
```

Y sin administrador, para que arranque al iniciar sesión:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1 -OnlyServer
```

- La tarea corre **al iniciar sesión**: el equipo debe quedar encendido, sin
  suspensión y con la sesión de Windows abierta (no es un servicio).
- Desactive la suspensión en el equipo fijo: *Configuración → Sistema →
  Energía → Suspensión: Nunca*.

---

## 3. En la laptop: pasar a cliente

```powershell
# 1) detener el servidor (si aún vive) y quitarle la tarea de servidor
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
Unregister-ScheduledTask -TaskName 'NubePrivada-Server' -Confirm:$false

# 2) copiar el certificado NUEVO del equipo destino y confiar en él
Copy-Item "<ruta>\server.crt" "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" -Force
Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" -CertStoreLocation Cert:\CurrentUser\Root
```

`<ruta>\server.crt` es `<dataDir>\certs\server.crt` del equipo destino (el nuevo,
no el de la laptop). Importante: ese mismo archivo es el `caFile` del agente.

3. Edite `%LOCALAPPDATA%\NubePrivada\sync\config.json` y cambie solo la URL:

```json
{
  "serverUrl": "https://<NOMBRE-DESTINO>:8443",
  ...
  "caFile": "C:\\Users\\TuUsuario\\AppData\\Local\\NubePrivada\\certs\\server.crt",
  ...
}
```

4. Probar y dejar el agente arrancando solo:

```powershell
node sync\sync-agent.js status
node sync\sync-agent.js sync --dry-run --verbose    # comprueba TLS y sesión sin cambios
node sync\sync-agent.js sync                        # una pasada real
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1 -OnlyAgent
```

La sesión (token) sobrevive porque la base de datos restaurada es la misma; si
aparece `SIN_SESION`, ejecute `node sync\sync-agent.js login`.

5. Otros equipos de la casa (si los hay): copiar **el nuevo** `server.crt`,
   importarlo en *Entidades de certificación raíz de confianza* del usuario y
   abrir `https://<NOMBRE-DESTINO>:8443`. Si usan el agente, apuntar su
   `serverUrl` al nuevo equipo.

---

## 4. Verificación final

- En la laptop: navegador en `https://<NOMBRE-DESTINO>:8443` sin advertencia de
  certificado y con los mismos archivos.
- En la laptop: `node sync\sync-agent.js status` con sesión válida y sin errores;
  `sync.log` sin fallos de certificado.
- En el equipo destino: `node server\cli.js audit-verify` sin errores.
- Desde otro equipo de la red: `Test-NetConnection <NOMBRE-DESTINO> -Port 8443`
  debe dar `TcpTestSucceeded: True`.
- Panel *Administración* del equipo destino: usuarios, cuotas y estado correctos.

---

## 5. Rollback (si algo falla)

Mientras la laptop conserve su `%LOCALAPPDATA%\NubePrivada` y el `.npbackup`, se
puede volver atrás:

```powershell
# 1) detener el servidor nuevo
#    (en el equipo destino) powershell -File scripts\stop.ps1

# 2) en la laptop: volver a habilitar el servidor
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1 -OnlyServer

# 3) en la laptop, devolver el certificado y la URL originales de su config
```

Si el equipo destino ya recibió cambios después de la migración, **respáldelo
antes** de volver atrás: los cambios hechos en uno no están en el otro.

---

## 6. Notas de seguridad y mantenimiento

- **Un solo servidor vivo.** Nunca arranque la laptop y el equipo destino a la
  vez sobre datos distintos: los cambios divergen y los respaldos dejan de ser
  intercambiables.
- Tras verificar la migración, la copia de datos que queda en la laptop
  (llave maestra + blobs) es una segunda copia completa. Puede conservarla como
  respaldo temporal o eliminarla; lo recomendable es quedarse con el
  `.npbackup` cifrado y no con datos vivos.
- Programe el respaldo diario **en el equipo destino** (`scripts\backup.ps1`
  con `-Destino` a OneDrive o disco externo) y guarde la frase de paso aparte.
- BitLocker activo en el equipo destino: la instancia no tiene cifrado de
  extremo a extremo y la llave maestra viaja con los datos.
- Si más adelante quiere usar la laptop **fuera de casa** (acceso remoto real),
  instale Tailscale en el equipo destino y en la laptop, regenere el
  certificado después de instalar Tailscale (así el SAN incluye la IP `100.x`)
  y use `https://<IP-Tailscale>:8443`; no hace falta abrir puertos en el router.

---

## 7. Anexo: instalador automático por USB

El proyecto incluye dos scripts que automatizan la migración y el acceso de red:

- **`scripts/migrar-destino.ps1`** — instalador que se ejecuta en el equipo
  destino: copia el programa, aparta la carpeta de datos anterior (no la borra),
  restaura el respaldo, genera e importa el certificado de ese equipo, fija la
  URL por nombre de equipo, verifica la cadena de auditoría, arranca el
  servidor e instala la tarea al iniciar sesión. Acepta `-DryRun` (simulación
  sin escribir nada), `-InstallRoot` y `-NodePath`.
- **`scripts/allow-firewall.ps1`** — marca la red conectada como Privada y crea
  la regla de entrada TCP 8443. Requiere administrador.

Para preparar el paquete USB:

1. Detenga el servidor y el agente de la instancia original.
2. Cree el respaldo cifrado: `scripts\backup.ps1 -Destino <carpeta>`.
3. En la USB cree `<USB>\NP-Migracion\` con:
   - `NubePrivadaHarness\` (copia completa del proyecto),
   - el `.npbackup` en la raíz del paquete,
   - `Migrar.bat` que llame a
     `powershell -NoProfile -ExecutionPolicy Bypass -File "<USB>\NubePrivadaHarness\scripts\migrar-destino.ps1" -UsbRoot "<USB sin barra final>"`,
   - `PermitirAccesoRed.bat` que se autoeleve y ejecute `allow-firewall.ps1`.
   - Evite la barra final en `-UsbRoot`: `cmd.exe` la interpreta mal junto a
     las comillas (el `.bat` la quita con `%USB:~0,-1%`).
4. En el equipo destino: doble clic en `Migrar.bat`, escribir la frase de paso
   del respaldo y esperar `Migracion completada`; luego `PermitirAccesoRed.bat`.

El certificado nuevo también se puede obtener sin la USB: conéctese por TLS al
servidor (`https://<NOMBRE-DESTINO>:8443`, por ejemplo con Node usando
`rejectUnauthorized: false`) y guarde el certificado presentado como
`<dataDir>\certs\server.crt`; después impórtelo en *Entidades de certificación
raíz de confianza* del usuario. Ese archivo es además el `caFile` del agente.

Nota sobre clientes antiguos: el servidor escucha en IPv4 (`host: 0.0.0.0`).
Node/curl y los navegadores actuales prueban IPv4 e IPv6 y caen a IPv4 sin
problema, pero `Invoke-WebRequest` de PowerShell 5.1 puede agotar el tiempo de
espera si el nombre resuelve primero a IPv6; use `curl` o la IP de la LAN
(el certificado incluye la IP detectada al generarlo) para diagnósticos.
