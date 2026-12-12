# =============================================================================
# scripts/stop.ps1
# Detiene el servidor de Nube Privada lanzado por start.ps1.
#
# Verifica que el PID guardado en <dataDir>\run\server.pid corresponda
# realmente a un proceso node antes de terminarlo (no mata procesos ajenos).
# No requiere privilegios de administrador.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop.ps1
#   powershell ... -File scripts\stop.ps1 -DataDir D:\Nube
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$DataDir = Resolve-NpDataDir -DataDir $DataDir
$pidPath = Get-NpPidPath -DataDir $DataDir
$serverPid = Read-NpPid -DataDir $DataDir

if (-not $serverPid) {
    if (Invoke-NpHealthCheck -DataDir $DataDir -TimeoutSec 3) {
        Write-NpWarn 'No hay PID registrado, pero el servidor responde en /api/health.'
        Write-NpInfo 'Puede detenerlo manualmente (por ejemplo con el Administrador de tareas).'
        exit 1
    }
    Write-NpInfo 'El servidor no está en ejecución.'
    if (Test-Path -LiteralPath $pidPath) {
        Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    }
    exit 0
}

$process = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
if (-not $process) {
    Write-NpWarn ('El proceso con PID ' + $serverPid + ' ya no existe; se limpia el archivo PID.')
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    exit 0
}

if ($process.ProcessName -ne 'node') {
    Write-NpErr ('El PID ' + $serverPid + ' corresponde a "' + $process.ProcessName + '", no a node. No se detiene.')
    Write-NpInfo 'Revise el archivo ' + $pidPath + ' y elimínelo si es incorrecto.'
    exit 1
}

Write-NpInfo ('Deteniendo servidor PID ' + $serverPid + '...')
try {
    Stop-Process -Id $serverPid -Force -ErrorAction Stop
} catch {
    Write-NpErr ('No se pudo detener el proceso: ' + $_.Exception.Message)
    exit 1
}

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
        break
    }
}

Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
Write-NpOk 'Servidor detenido.'
exit 0
