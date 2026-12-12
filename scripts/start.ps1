# =============================================================================
# scripts/start.ps1
# Arranca el servidor de OwnDrive en segundo plano (ventana oculta).
#
# - Guarda el PID en <dataDir>\run\server.pid.
# - Espera a que GET /api/health responda (healthcheck.ps1).
# - Si ya hay un servidor en ejecución, no arranca otro.
# - Deja un registro de cada arranque en <dataDir>\logs\start.log.
# - Si el health check falla pero el puerto TCP responde, considera el arranque
#   correcto (el servidor está escuchando; el diagnóstico puede fallar por el
#   certificado o por una respuesta lenta al iniciar sesión).
# - No requiere privilegios de administrador.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start.ps1
#   powershell ... -File scripts\start.ps1 -DataDir D:\Nube -TimeoutSec 90
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [int]$TimeoutSec = 60,
    [switch]$NoHealthCheck
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$DataDir = Resolve-NpDataDir -DataDir $DataDir
$node = Get-NpNodePath -RepositoryRoot $repo
$serverScript = Join-Path $repo 'server\index.js'

if (-not (Test-Path -LiteralPath $serverScript)) {
    throw ('No se encontró ' + $serverScript + '. El repositorio está incompleto.')
}

$env:NP_DATA_DIR = $DataDir
$localUrl = Get-NpLocalUrl -DataDir $DataDir
$port = Get-NpPort -DataDir $DataDir

$runDir = Join-Path $DataDir 'run'
$logDir = Join-Path $DataDir 'logs'
foreach ($directory in @($runDir, $logDir)) {
    if (-not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
}

$startLog = Join-Path $logDir 'start.log'
function Add-StartLog {
    param([string]$Message)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    try {
        if (Test-Path -LiteralPath $startLog) {
            if ((Get-Item -LiteralPath $startLog).Length -gt 1MB) {
                Move-Item -LiteralPath $startLog -Destination ($startLog + '.old') -Force
            }
        }
        Add-Content -LiteralPath $startLog -Value $line -Encoding UTF8
    } catch { }
}

function Test-NpLocalPort {
    param([int]$LocalPort, [int]$TimeoutMs = 1500)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $LocalPort, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($async)
        return $true
    } catch {
        return $false
    } finally {
        try { $client.Close() } catch { }
    }
}

Add-StartLog ('Arranque solicitado. node=' + $node + ' dataDir=' + $DataDir + ' puerto=' + $port)

$pidPath = Get-NpPidPath -DataDir $DataDir
$existingPid = Read-NpPid -DataDir $DataDir
if ($existingPid) {
    $existingProcess = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
    if ($existingProcess -and $existingProcess.ProcessName -eq 'node') {
        Add-StartLog ('Ya hay un proceso node con PID ' + $existingPid + '; no se arranca otro.')
        Write-NpWarn ('El servidor ya parece estar en ejecución (PID ' + $existingPid + ').')
        Write-NpInfo 'Para reiniciarlo use stop.ps1 y luego start.ps1.'
        exit 0
    }
    Add-StartLog ('PID ' + $existingPid + ' obsoleto; se descarta el archivo.')
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
}

if (-not $NoHealthCheck) {
    if (Invoke-NpHealthCheck -DataDir $DataDir -Url $localUrl -TimeoutSec 3) {
        Add-StartLog 'Ya responde /api/health; no se arranca otro proceso.'
        Write-NpWarn 'Ya hay un servidor respondiendo en /api/health (iniciado manualmente). No se arranca otro.'
        exit 0
    }
    if (Test-NpLocalPort -LocalPort $port) {
        Add-StartLog ('El puerto ' + $port + ' responde pero /api/health no; no se arranca otro proceso.')
        Write-NpWarn ('El puerto ' + $port + ' ya está escuchando (servidor en marcha o proceso ajeno).')
        exit 0
    }
}

$stdoutLog = Join-Path $logDir 'server.out.log'
$stderrLog = Join-Path $logDir 'server.err.log'

Write-NpInfo ('Arrancando servidor con Node: ' + $node)
Write-NpInfo ('Working directory: ' + $repo)
Write-NpInfo ('dataDir: ' + $DataDir)
Add-StartLog ('Lanzando node: ' + $node)

$serverArguments = '"' + $serverScript + '"'
try {
    $process = Start-Process `
        -FilePath $node `
        -ArgumentList $serverArguments `
        -WorkingDirectory $repo `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
} catch {
    Add-StartLog ('ERROR al lanzar node: ' + $_.Exception.Message)
    throw ('No se pudo iniciar el servidor: ' + $_.Exception.Message)
}

$process.Id | Set-Content -LiteralPath $pidPath -Encoding ASCII
Add-StartLog ('Servidor lanzado con PID ' + $process.Id + '; esperando /api/health (max ' + $TimeoutSec + ' s).')
Write-NpInfo ('Servidor lanzado con PID ' + $process.Id + '. Esperando /api/health...')

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$healthy = $false
$attempt = 0
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 700
    if ($process.HasExited) {
        Add-StartLog ('El proceso node terminó con código ' + $process.ExitCode + ' antes de responder.')
        break
    }
    if ($NoHealthCheck) {
        $healthy = $true
        break
    }
    $attempt += 1
    if (Invoke-NpHealthCheck -DataDir $DataDir -Url $localUrl -TimeoutSec 3) {
        $healthy = $true
        break
    }
    if ($attempt % 7 -eq 0) {
        Add-StartLog ('Aún sin respuesta de /api/health; proceso vivo (intento ' + $attempt + ').')
    }
}

if (-not $healthy) {
    $listening = Test-NpLocalPort -LocalPort $port
    if ($process -and -not $process.HasExited -and $listening) {
        Add-StartLog ('Health check falló pero el puerto ' + $port + ' responde: se considera arrancado.')
        Write-NpWarn ('El diagnóstico /api/health no respondió, pero el puerto ' + $port + ' está escuchando: el servidor quedó en ejecución.')
        $healthy = $true
    }
}

if (-not $healthy) {
    $message = 'El servidor no respondió en /api/health en ' + $TimeoutSec + ' segundos.'
    Add-StartLog ('ERROR: ' + $message)
    Write-NpErr $message
    foreach ($logFile in @($stdoutLog, $stderrLog)) {
        if (Test-Path -LiteralPath $logFile) {
            $tail = Get-Content -LiteralPath $logFile -Tail 20 -ErrorAction SilentlyContinue
            foreach ($line in $tail) { Add-StartLog ('  ' + $line) }
        }
    }
    if ($process -and -not $process.HasExited) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    exit 1
}

$serverUrl = Get-NpServerUrl -DataDir $DataDir
Add-StartLog ('Servidor en ejecución. PID=' + $process.Id + ' URL base=' + $serverUrl)
Write-NpOk ('Servidor en ejecución (PID ' + $process.Id + ').')
Write-Host ('  URL local : ' + $localUrl + '/')
Write-Host ('  URL base  : ' + $serverUrl + '/')
Write-Host ('  PID       : ' + $pidPath)
Write-Host ('  Registro  : ' + (Join-Path $logDir 'server.out.log'))
exit 0