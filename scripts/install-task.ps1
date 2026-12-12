# =============================================================================
# scripts/install-task.ps1
# Instala las tareas programadas de OwnDrive. NINGUNA requiere
# administrador: las dos se ejecutan como el USUARIO ACTUAL al iniciar sesión.
#
#   NubePrivada-Server     arranca el servidor AL INICIAR SESIÓN del usuario
#                          actual (RunLevel Limited). El servidor necesita
#                          leer dataDir\keys\master.key y certs\server.pfx,
#                          cuyos permisos son del usuario que ejecutó
#                          make-cert.ps1; por eso debe correr con ese usuario
#                          y no como SYSTEM.
#   NubePrivada-SyncAgent  arranca el agente de sincronización AL INICIAR
#                          SESIÓN del usuario actual (RunLevel Limited).
#
# El servidor se lanza con -WindowStyle Hidden y argumentos explícitos
# (-DataDir), de modo que funciona sin depender del directorio de trabajo.
# El agente se lanza a través de agent-hidden.vbs con wscript (sin ninguna
# ventana) y con un retardo de 45 s, para que Tailscale/DNS ya estén listos al
# iniciar sesión y no falle el primer intento de resolución del nombre.
#
# Consecuencia del arranque al iniciar sesión: el servidor solo está activo
# mientras haya una sesión del usuario abierta; al cerrar sesión se detiene.
# Para arranque sin sesión (servicio/SYSTEM) habría que abrir ACLs explícitas
# sobre keys\ y certs\ para esa cuenta; NO se implementa por defecto.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-task.ps1
#   powershell ... -File scripts\install-task.ps1 -OnlyAgent
#   powershell ... -File scripts\install-task.ps1 -OnlyServer
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [switch]$OnlyServer,
    [switch]$OnlyAgent
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$DataDir = Resolve-NpDataDir -DataDir $DataDir
$startScript = Join-Path $PSScriptRoot 'start.ps1'
$agentScript = Join-Path $PSScriptRoot 'agent.ps1'
$agentLauncher = Join-Path $PSScriptRoot 'agent-hidden.vbs'
$serverTaskName = 'NubePrivada-Server'
$agentTaskName = 'NubePrivada-SyncAgent'
$powershellExe = Join-Path $PSHOME 'powershell.exe'
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

foreach ($script in @($startScript, $agentScript, $agentLauncher)) {
    if (-not (Test-Path -LiteralPath $script)) {
        throw ('Falta el script ' + $script)
    }
}

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 2) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

$exitCode = 0

function Register-NpLogonTask {
    <#
    .SYNOPSIS
      Registra una tarea que se ejecuta al iniciar sesión del usuario actual,
      con RunLevel Limited (sin privilegios elevados) y sin ventana.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$TaskName,
        [Parameter(Mandatory = $true)][string]$ScriptPath,
        [Parameter(Mandatory = $true)][string]$Description,
        [int]$DelaySeconds = 0,
        [int]$RepetitionMinutes = 0,
        [switch]$UseHiddenLauncher
    )
    if ($UseHiddenLauncher) {
        $arguments = '"' + $agentLauncher + '" "' + $ScriptPath + '" "' + $DataDir + '"'
        $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument $arguments
    } else {
        $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ScriptPath + '" -DataDir "' + $DataDir + '"'
        $action = New-ScheduledTaskAction -Execute $powershellExe -Argument $arguments
    }
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
    if ($DelaySeconds -gt 0) {
        $trigger.Delay = ('PT' + $DelaySeconds + 'S')
    }
    if ($RepetitionMinutes -gt 0) {
        $once = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
            -RepetitionInterval (New-TimeSpan -Minutes $RepetitionMinutes) `
            -RepetitionDuration (New-TimeSpan -Days 30)
        $trigger.Repetition = $once.Repetition
    }
    $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
    try {
        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $action `
            -Trigger $trigger `
            -Principal $principal `
            -Settings $settings `
            -Description $Description `
            -Force | Out-Null
    } catch {
        Write-NpErr ('No se pudo registrar la tarea ' + $TaskName + ': ' + $_.Exception.Message)
        return $false
    }
    Write-NpOk ('Tarea instalada: ' + $TaskName + ' (usuario ' + $identity + ', al iniciar sesión, sin administrador)')
    return $true
}

if (-not $OnlyAgent) {
    if (-not (Register-NpLogonTask `
        -TaskName $serverTaskName `
        -ScriptPath $startScript `
        -Description 'Arranca el servidor de OwnDrive al iniciar sesión y lo vigila cada 5 minutos.' `
        -DelaySeconds 20 `
        -RepetitionMinutes 5)) {
        $exitCode = 1
    }
}
if (-not $OnlyServer) {
    if (-not (Register-NpLogonTask `
        -TaskName $agentTaskName `
        -ScriptPath $agentScript `
        -Description 'Inicia el agente de sincronización de OwnDrive al iniciar sesión (oculto, retardo 45 s).' `
        -UseHiddenLauncher `
        -DelaySeconds 45)) {
        $exitCode = 1
    }
}

if ($exitCode -eq 0) {
    Write-Host ''
    Write-NpInfo 'Tareas instaladas (no requieren administrador).'
    Write-NpInfo 'El servidor arranca con la sesión del usuario; al cerrar sesión se detiene.'
    Write-NpInfo 'Para quitarlas use: scripts\uninstall-task.ps1'
} else {
    Write-NpWarn 'Alguna tarea no pudo instalarse (vea los avisos anteriores).'
}
exit $exitCode