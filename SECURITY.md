# Seguridad

## Estado

OwnDrive es un proyecto autoalojado en desarrollo. **No ha sido auditado por un tercero
independiente** para uso en producción crítica. Úsalo con datos sensibles solo después de
revisar `docs/SEGURIDAD.md` y `docs/REVISION-SEGURIDAD.md`.

El servidor cifra el contenido y los nombres **en reposo**, pero **no es cifrado de extremo
a extremo**: quien administra el servidor y la llave maestra puede leer los datos. Esa es una
decisión de diseño, no una vulnerabilidad.

## Cómo reportar una vulnerabilidad

- No publiques detalles explotables en un issue público.
- Usa **GitHub Security Advisories** del repositorio (*Security → Report a vulnerability*).
- Incluye: versión, sistema operativo, pasos para reproducir, impacto y, si puedes, una
  propuesta de mitigación.
- No adjuntes datos reales, contraseñas, llaves, certificados ni copias `.npbackup`.

## Buenas prácticas para despliegues

- Usa HTTPS con un certificado válido o de confianza solo en tus dispositivos.
- No expongas el puerto 8443 directamente a Internet. Usa una VPN de malla (por ejemplo
  Tailscale), un túnel con autenticación o un proxy inverso endurecido.
- Contraseñas largas y únicas, 2FA activado y sesiones revocadas cuando corresponda.
- Protege el equipo y la cuenta de Windows (BitLocker, inicio de sesión seguro).
- Guarda la frase de paso de los respaldos **fuera** del servidor.
- Mantén una copia cifrada fuera del equipo (por ejemplo, OneDrive u otro destino) y prueba
  la restauración periódicamente.
- Revisa los permisos del directorio de datos: `%LOCALAPPDATA%\NubePrivada` (o el `dataDir`
  configurado). Solo el usuario que ejecuta el servidor debe poder leerlo.

## Alcance

Este documento cubre el código de este repositorio. No cubre la seguridad física del equipo,
la red doméstica, Windows, Tailscale, OneDrive ni otros servicios externos.