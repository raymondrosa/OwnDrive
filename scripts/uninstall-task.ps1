# =============================================================================
# scripts/uninstall-task.ps1
# Quita las tareas programadas NubePrivada-Server y NubePrivada-SyncAgent.
#
# Las dos tareas son del usuario actual y se ejecutan al iniciar sesión, así
# que normalmente no hace falta administrador para eliminarlas.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall-task.ps1
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$tasks = @('NubePrivada-SyncAgent', 'NubePrivada-Server')

$failed = $false
foreach ($name in $tasks) {
    try {
        $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $existing) {
            Write-NpInfo ('La tarea ' + $name + ' no existe.')
            continue
        }
        Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop
        Write-NpOk ('Tarea eliminada: ' + $name)
    } catch {
        Write-NpErr ('No se pudo eliminar la tarea ' + $name + ': ' + $_.Exception.Message)
        if (-not (Test-NpAdmin)) {
            Write-NpInfo 'Si la tarea se creó con otra cuenta, ejecute este script como administrador.'
        }
        $failed = $true
    }
}

if ($failed) {
    exit 1
}
exit 0
