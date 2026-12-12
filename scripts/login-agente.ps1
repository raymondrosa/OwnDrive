# =============================================================================
# scripts/login-agente.ps1
# Inicia sesion del agente de sincronizacion usando el Node correcto, aunque
# el comando "node" no este en el PATH del usuario.
#
# Uso (en la laptop, desde cualquier carpeta):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\login-agente.ps1
#
# Pide usuario y contrasena (y codigo 2FA si esta activado) y guarda un token
# revocable en <dataDir>\sync\session.json. No guarda la contrasena.
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$node = Get-NpNodePath -RepositoryRoot $repo
$agent = Join-Path $repo 'sync\sync-agent.js'
if (-not (Test-Path -LiteralPath $agent)) {
    throw ('No se encontro ' + $agent)
}

Write-Host 'Iniciando sesion del agente de OwnDrive...'
Write-Host ('Node: ' + $node)
Write-Host 'Escribe el mismo usuario y contrasena que usas en el panel.'
Write-Host ''

Push-Location $repo
try {
    & $node $agent login
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($code -ne 0) {
    Write-Host ''
    Write-Host ('[!] El login fallo (codigo ' + $code + '). Revisa el mensaje de arriba.') -ForegroundColor Yellow
    exit $code
}

Write-Host ''
Write-Host '[OK] Sesion guardada. El agente la usara en su proxima pasada (menos de un minuto).'
Write-Host 'Puedes comprobar el estado con:'
Write-Host '  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\estado-agente.ps1'
exit 0