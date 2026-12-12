# Contribuir

¡Gracias por el interés! Este proyecto intenta mantenerse **sin dependencias npm** y con
módulos nativos de Node.

## Requisitos

- Windows 11 (los scripts de operación son de Windows; el servidor es Node estándar).
- Node.js 22.5 o superior (probado con Node 24).
- PowerShell 5.1 o PowerShell 7 para los scripts.

## Desarrollo

```powershell
node server/cli.js init --data-dir "$env:TEMP\np-dev"
node server/cli.js create-user --username dev --admin --data-dir "$env:TEMP\np-dev"
$env:NP_DATA_DIR = "$env:TEMP\np-dev"
node server/index.js
```

Las pruebas usan directorios temporales y puertos efímeros:

```powershell
npm test
# o
node --test "tests/*.test.js"
```

## Reglas del proyecto

- No agregar dependencias npm sin una discusión previa.
- El panel debe seguir funcionando con la CSP estricta: nada de scripts, estilos o manejadores
  inline.
- Los cambios de API deben actualizar `docs/CONTRATO.md` y, si aplica, `docs/API.md`.
- Añadir pruebas para comportamiento nuevo o corregido.
- No incluir datos reales, certificados, llaves, respaldos `.npbackup`, tokens ni rutas
  personales en issues, PRs o capturas.

## Pull requests

1. Abre un issue para cambios grandes.
2. Mantén el cambio enfocado y con pruebas.
3. Describe el impacto de seguridad, si lo hay.
4. Acepta la licencia MIT del proyecto.