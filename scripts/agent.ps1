# =============================================================================
# scripts/agent.ps1
# Lanza el agente de sincronización en modo "watch" (vigilancia continua).
#
# La tarea programada NubePrivada-SyncAgent ejecuta este script al iniciar
# sesión, con -WindowStyle Hidden, para que el agente quede en segundo plano
# sin mostrar ninguna ventana.
#
# Uso manual:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\agent.ps1
#   powershell ... -File scripts\agent.ps1 -DataDir D:\Nube -VerboseLog
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [string]$Config,
    # OJO: no usar [switch]$Verbose: [CmdletBinding()] ya define el parámetro
    # común -Verbose y PowerShell 5.1 falla con "parámetro definido varias veces".
    [switch]$VerboseLog
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$DataDir = Resolve-NpDataDir -DataDir $DataDir
$node = Get-NpNodePath -RepositoryRoot $repo
$agent = Join-Path $repo 'sync\sync-agent.js'

if (-not (Test-Path -LiteralPath $agent)) {
    throw ('No se encontró ' + $agent)
}

$env:NP_DATA_DIR = $DataDir
$arguments = @($agent, 'watch')
if ($Config) {
    $arguments += @('--config', $Config)
}
if ($VerboseLog) {
    $arguments += '--verbose'
}

Write-NpInfo ('Iniciando agente de sincronización (dataDir: ' + $DataDir + ')')

# Lanzar node sin consola visible y con la salida redirigida a logs. La tarea
# programada arranca este script con wscript (agent-hidden.vbs); asi no aparece
# ninguna ventana al iniciar sesion y cerrarla no puede matar la sincronizacion.
$logDir = Join-Path $DataDir 'logs'
if (-not (Test-Path -LiteralPath $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}
$stdoutLog = Join-Path $logDir 'agent.out.log'
$stderrLog = Join-Path $logDir 'agent.err.log'
$argumentString = ($arguments | ForEach-Object {
    if ($_ -match '\s') { '"' + $_ + '"' } else { $_ }
}) -join ' '
$process = Start-Process `
    -FilePath $node `
    -ArgumentList $argumentString `
    -WorkingDirectory $repo `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -PassThru
$process.WaitForExit()
exit $process.ExitCode
