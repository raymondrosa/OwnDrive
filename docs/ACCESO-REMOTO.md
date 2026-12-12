# Acceso remoto — Nube Privada

Cómo usar el servidor de casa desde fuera sin exponerlo a Internet ni abrir
puertos en el router. La opción recomendada es **Tailscale** (VPN malla sobre
WireGuard); también se resumen las alternativas.

## Situación de partida

- Servidor: `MI-SERVIDOR`, IP de LAN `192.168.1.10`, panel en
  `https://MI-SERVIDOR:8443`.
- Certificado TLS: cubre `localhost`, el nombre del equipo y las IP de la LAN
  (`scripts/make-cert.ps1`).
- Clientes: laptop(s) en la misma red, con el agente de sincronización.
- Desde fuera de casa el puerto 8443 no es alcanzable (no hay redirección en el
  router) y el certificado no cubre ningún nombre externo.

## Opciones

| Opción | Cómo funciona | Ventaja | Inconveniente |
|---|---|---|---|
| **Tailscale** (recomendada) | VPN malla: cada equipo se conecta al tailnet y se ve por IP `100.x` o por nombre `*.ts.net` | Sin abrir puertos, funciona detrás de NAT/CGNAT, tráfico cifrado WireGuard, gratis para uso personal | Hay que instalar el cliente en cada equipo |
| Cloudflare Tunnel | `cloudflared` publica el servicio con una URL pública y TLS real | No requiere instalar nada en el cliente; vale para cualquier navegador | Requiere dominio propio en Cloudflare; el tráfico pasa por Cloudflare y el servicio queda expuesto a Internet |
| Redirección de puerto + DDNS | Abrir el 8443 en el router hacia el servidor y usar un nombre dinámico | Sencillo si el ISP da IP pública | Muchos ISP usan CGNAT; expone el puerto; certificado para el nombre DDNS; no recomendado |
| Migrar a un VPS | Servidor 24/7 con dominio y certificado real | Independiente de la casa; disponibilidad total | Coste mensual y migración ([docs/DESPLIEGUE.md](DESPLIEGUE.md) §9) |

## Tailscale, paso a paso

### 1. Cuenta e instalación

1. Cree una cuenta en <https://tailscale.com> (el plan personal gratuito suele
   permitir 3 usuarios y 100 dispositivos; confirme los límites actuales).
2. Instale **Tailscale** en `MI-SERVIDOR` (el servidor), en la laptop y, si
   quiere, en el móvil (app iOS/Android). En Windows requiere administrador.
3. Inicie sesión con la **misma cuenta** en todos los equipos.
4. En el servidor, anote los datos del tailnet:

   ```powershell
   tailscale status
   tailscale ip -4        # por ejemplo 100.64.0.5
   ```

   El nombre MagicDNS sería del estilo `mi-servidor.<tailnet>.ts.net`
   (visible en la consola de administración de Tailscale o en `tailscale status`).

### 2. Certificado TLS con el nombre/IP del tailnet

El certificado actual no cubre el tailnet: hay que regenerarlo incluyendo el
nombre y/o la IP `100.x`. En el servidor:

```powershell
# 1) detener el servidor
powershell -NoProfile -ExecutionPolicy Bypass -File C:\NubePrivadaHarness\scripts\stop.ps1

# 2) regenerar el certificado con los datos del tailnet
powershell -NoProfile -ExecutionPolicy Bypass -File C:\NubePrivadaHarness\scripts\make-cert.ps1 `
    -DataDir "$env:LOCALAPPDATA\NubePrivada" -Force `
    -ExtraDnsName "mi-servidor.<tailnet>.ts.net" -ExtraIpAddress "100.64.0.5"

# 3) confiar en el certificado en el propio servidor (lo necesita start.ps1)
Import-Certificate -FilePath "$env:LOCALAPPDATA\NubePrivada\certs\server.crt" -CertStoreLocation Cert:\CurrentUser\Root

# 4) arrancar
powershell -NoProfile -ExecutionPolicy Bypass -File C:\NubePrivadaHarness\scripts\start.ps1
```

- `-ExtraIpAddress` es imprescindible si va a usar `https://100.x:8443`;
  `-ExtraDnsName` si prefiere el nombre MagicDNS.
- Estos parámetros se agregaron a `make-cert.ps1` para este caso.
- Después de regenerar, **todos los clientes deben reimportar el nuevo
  `server.crt`** (navegador y `caFile` del agente).

### 3. Firewall del servidor (administrador)

La regla del puerto 8443 se creó para el perfil Privado de la LAN; el tráfico
del tailnet llega por otra interfaz. Agregue una regla específica:

```powershell
New-NetFirewallRule -DisplayName "Nube Privada (Tailscale 8443)" `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 `
    -InterfaceAlias "Tailscale" -Profile Any
```

Compruebe el nombre de la interfaz con `Get-NetAdapter` si no se llama
`Tailscale`. Alternativa: `Set-NetConnectionProfile -InterfaceAlias 'Tailscale'
-NetworkCategory Private` y reutilizar la regla del perfil Privado.

### 4. Configurar la laptop (y otros clientes)

1. Instale Tailscale e inicie sesión con la misma cuenta.
2. Actualice el `serverUrl` del agente a la dirección del tailnet:

   ```json
   {
     "serverUrl": "https://mi-servidor.<tailnet>.ts.net:8443",
     "caFile": "C:\\Users\\TuUsuario\\AppData\\Local\\NubePrivada\\certs\\server.crt",
     ...
   }
   ```

   (o `https://100.64.0.5:8443` si usó la IP).
3. Copie el **nuevo** `server.crt` del servidor a `<dataDir>\certs\server.crt`,
   impórtelo en *Entidades de certificación raíz de confianza* del usuario y
   reinicie el agente:

   ```powershell
   node sync\sync-agent.js sync --dry-run --verbose
   node sync\sync-agent.js sync
   ```

4. En el navegador: `https://mi-servidor.<tailnet>.ts.net:8443`.

También se puede obtener el certificado del propio servidor por TLS (sin
copiarlo a mano) y guardarlo como `server.crt`, como se hizo en la migración.

### 5. Comprobar fuera de casa

- Con el móvil como punto de acceso (o cualquier red externa): navegador en la
  URL del tailnet y `sync-agent.js status` / `sync` en la laptop.
- En el servidor: `tailscale status` debe mostrar la laptop conectada (`direct`
  o `relay`). Si usa `relay`, el tráfico pasa por un servidor DERP de
  Tailscale, pero sigue cifrado.
- `Test-NetConnection <IP-tailnet> -Port 8443` debe dar `TcpTestSucceeded: True`.

## Seguridad

- **No abra el 8443 en el router** si usa Tailscale: no hace falta y evita
  exponer la nube a Internet.
- Proteja la cuenta de Tailscale con 2FA; use las ACL de Tailscale para limitar
  qué dispositivos ven el servidor.
- Mantenga el 2FA de la nube, contraseñas fuertes y BitLocker en el servidor y
  en la laptop.
- Revocar un dispositivo perdido: en la consola de Tailscale y, para el agente,
  cerrar su sesión desde el panel de administración de la nube.
- El servidor sigue arrancando **al iniciar sesión**: el equipo debe estar
  encendido, sin suspensión y con la sesión abierta.
- La nube no tiene cifrado extremo a extremo: Tailscale cifra el transporte,
  pero el servidor sigue custodiando los datos y la llave maestra.

## Notas y alternativas

- La IP de LAN del servidor puede cambiar por DHCP; en casa use el **nombre**
  (`https://MI-SERVIDOR:8443`), y fuera de casa el nombre/IP del tailnet (son
  estables por nodo).
- Si más adelante cambia el nombre o la IP del tailnet, regenere el certificado
  con `-ExtraDnsName` / `-ExtraIpAddress` y vuelva a importarlo en los clientes.
- **Cloudflare Tunnel** (resumen): requiere dominio en Cloudflare; `cloudflared`
  se ejecuta junto al servidor y publica una URL con TLS real. Es la opción si
  necesita acceso desde dispositivos donde no puede instalar Tailscale, a cambio
  de exponer el servicio a Internet y depender de Cloudflare.
- **Migrar a un VPS**: si necesita disponibilidad 24/7 sin depender del equipo
  de casa, siga [docs/DESPLIEGUE.md](DESPLIEGUE.md) §9.

## Acceso desde el móvil (iPhone / Android)

1. Instala **Tailscale** en el teléfono (App Store / Play Store) e inicia
   sesión con la misma cuenta que el servidor y la laptop.
2. Instala la **CA de la nube** para que el navegador no advierta:
   - El certificado del servidor incluye `BasicConstraints CA=TRUE` (lo exigen
     iOS/macOS para confiar en una raíz) y SAN con el nombre LAN, el nombre del
     tailnet y las IPs.
   - **iPhone/iPad**: instala un perfil de configuración `.mobileconfig` con el
     certificado en un payload `com.apple.security.root` (`PayloadContent` =
     DER en base64). Se puede servir por **HTTPS** con certificado válido o
     enviar el archivo por Taildrop/correo/OneDrive. Luego:
     *Ajustes → General → VPN y gestión de dispositivos → Perfil descargado →
     Instalar* y *Ajustes → General → Información → Ajustes de confianza de
     certificados →* activar la confianza total del nombre del servidor.
   - **Android**: instala el `server.crt` (PEM) como CA de usuario:
     *Ajustes → Seguridad → Cifrado y credenciales → Instalar un certificado →
     Certificado de CA*.
   - Ojo: Safari fuerza HTTPS, así que **no sirve** publicar el `.cer` por HTTP
     simple (`no se pudo establecer conexión segura`). Usa HTTPS con
     certificado válido o entrega el archivo (Taildrop, correo, OneDrive).
3. URLs:
   - Fuera de casa: `https://<nombre-del-servidor>.<tailnet>.ts.net:8443/`
     (Tailscale conectado).
   - En casa con la misma Wi-Fi: `https://<IP-LAN-del-servidor>:8443/`
     (el certificado incluye la IP detectada al generarlo).
4. En el móvil no hay agente de sincronización: se usa el **panel web** para
   subir, descargar y compartir archivos.

Copias útiles (certificado público y perfil) quedan en el escritorio del
usuario del servidor: `CA-NubePrivada.cer`, `CA-NubePrivada.crt` y
`NubePrivada-CA2.mobileconfig` (este último con el certificado vigente).