# =============================================================================
# scripts/programar-backup.ps1
# Respaldo cifrado diario de Nube Privada, desatendido.
#
#   - Configura la frase de paso UNA vez y la guarda cifrada con DPAPI: solo el
#     usuario de Windows que la guardo puede descifrarla (la frase nunca queda
#     en texto plano ni en el historial).
#   - Hace un respaldo inmediato, lo verifica descifrandolo y lo copia al
#     destino (idealmente una carpeta de OneDrive o un disco externo).
#   - Registra la tarea diaria "NubePrivada-Backup" (no requiere administrador).
#   - Deja un registro en <dataDir>\backups\backup.log.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\programar-backup.ps1
#   ... -Destino "D:\Copias" -At "02:00" -Keep 7
#   ... -NoTask          (configura y respalda, sin registrar la tarea)
#   ... -Uninstall       (quita la tarea programada)
#   ... -RegisterOnly -PassphraseFile "<ruta>"   (solo (re)instala la tarea)
#
# Modo tarea (lo usa el Programador de tareas; no pregunta nada):
#   ... -Run -DataDir "<dataDir>" -PassphraseFile "<ruta.dpapi>" [-Destino ...] [-Keep 7]
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [string]$Destino,
    [int]$Keep = 7,
    [string]$At = '02:00',
    [string]$PassphraseFile,
    [string]$LogFile,
    [switch]$Run,
    [switch]$RegisterOnly,
    [switch]$Uninstall,
    [switch]$NoTask,
    [switch]$NoBackup
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$DataDir = Resolve-NpDataDir -DataDir $DataDir
$node = Get-NpNodePath -RepositoryRoot $repo
$cli = Join-Path $repo 'server\cli.js'
$backupDir = Join-Path $DataDir 'backups'
$taskName = 'NubePrivada-Backup'
$passFileDefault = Join-Path $backupDir 'backup-pass.dpapi'
$powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not $LogFile) { $LogFile = Join-Path $backupDir 'backup.log' }
if ($Keep -lt 1) { throw 'El parametro -Keep debe ser al menos 1.' }

function Ensure-BackupDir {
    if (-not (Test-Path -LiteralPath $backupDir)) {
        New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    }
    if (-not (Test-Path -LiteralPath $cli)) {
        throw ('Falta ' + $cli + '. El repositorio esta incompleto.')
    }
}

function Add-BackupLog {
    <# Escribe una linea en consola y en el registro, con fecha y hora. #>
    param([string]$Message)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    Write-Host $line
    try {
        $directory = Split-Path -Path $LogFile -Parent
        if ($directory -and -not (Test-Path -LiteralPath $directory)) {
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
        }
        if (Test-Path -LiteralPath $LogFile) {
            if ((Get-Item -LiteralPath $LogFile).Length -gt 1MB) {
                Move-Item -LiteralPath $LogFile -Destination ($LogFile + '.old') -Force
            }
        }
        Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    } catch {
        # el registro es auxiliar: no debe tumbar el respaldo
    }
}

function Get-PlainPassphrase {
    <# Descifra con DPAPI la frase de paso guardada. #>
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        throw ('No existe la frase de paso guardada: ' + $Path + '. Ejecute el script sin -Run para configurarla.')
    }
    $encrypted = (Get-Content -LiteralPath $Path -Raw).Trim()
    $secure = ConvertTo-SecureString -String $encrypted
    $pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Save-DpapiPassphrase {
    <# Guarda la frase de paso cifrada con DPAPI (solo el usuario actual). #>
    param(
        [Parameter(Mandatory = $true)][string]$Plain,
        [Parameter(Mandatory = $true)][string]$Path
    )
    Ensure-BackupDir
    $secure = ConvertTo-SecureString -String $Plain -AsPlainText -Force
    $encrypted = ConvertFrom-SecureString -SecureString $secure
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $encrypted, $utf8NoBom)
    try {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls.exe $Path /inheritance:r /grant:r ('"' + $identity + ':(R,W)"') | Out-Null
    } catch {
        Write-NpWarn 'No se pudo restringir la ACL del archivo de frase de paso.'
    }
}

function Remove-OldBackups {
    <# Conserva los $Keep respaldos mas recientes de una carpeta. #>
    param([string]$Directory)
    $copies = @(Get-ChildItem -LiteralPath $Directory -Filter 'nube-*.npbackup' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending)
    if ($copies.Count -le $Keep) { return }
    for ($i = $Keep; $i -lt $copies.Count; $i++) {
        Remove-Item -LiteralPath $copies[$i].FullName -Force -ErrorAction SilentlyContinue
        Add-BackupLog ('Rotacion: eliminado ' + $copies[$i].Name)
    }
}

function Invoke-BackupOnce {
    <# Crea el respaldo, lo verifica, lo copia al destino y rota. #>
    param([Parameter(Mandatory = $true)][string]$Plain)
    Ensure-BackupDir
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $outFile = Join-Path $backupDir ('nube-' + $stamp + '.npbackup')
    Add-BackupLog ('Iniciando respaldo en ' + $env:COMPUTERNAME + ': ' + $outFile)

    $previousDataDir = $env:NP_DATA_DIR
    $previousEap = $ErrorActionPreference
    $env:NP_DATA_DIR = $DataDir
    # 2>&1 convierte el stderr de node en ErrorRecord; con EAP Stop abortaria.
    $ErrorActionPreference = 'Continue'
    try {
        $output = @($Plain | & $node $cli backup --out $outFile 2>&1)
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousEap
        $env:NP_DATA_DIR = $previousDataDir
    }
    foreach ($line in $output) { Add-BackupLog ([string]$line) }
    if ($code -ne 0) { throw ('"server\cli.js backup" fallo con codigo ' + $code) }
    if (-not (Test-Path -LiteralPath $outFile)) { throw ('No se creo el respaldo: ' + $outFile) }
    $sizeMb = [Math]::Round((Get-Item -LiteralPath $outFile).Length / 1MB, 2)
    Add-BackupLog ('Respaldo creado (' + $sizeMb + ' MB): ' + $outFile)

    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $check = @($Plain | & $node $cli restore --check --in $outFile 2>&1)
        $checkCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousEap
    }
    foreach ($line in $check) { Add-BackupLog ([string]$line) }
    if ($checkCode -ne 0) { throw 'La verificacion del respaldo fallo (no se pudo descifrar).' }
    Add-BackupLog 'Respaldo verificado correctamente.'

    if ($Destino) {
        if (-not (Test-Path -LiteralPath $Destino)) {
            New-Item -ItemType Directory -Path $Destino -Force | Out-Null
        }
        $target = Join-Path $Destino ([System.IO.Path]::GetFileName($outFile))
        Copy-Item -LiteralPath $outFile -Destination $target -Force
        Add-BackupLog ('Copia en destino: ' + $target)
        Remove-OldBackups -Directory $Destino
    }

    Remove-OldBackups -Directory $backupDir
    return $outFile
}

function Get-AutoDestino {
    <# Primera carpeta de OneDrive del usuario, con subcarpeta CopiasNube. #>
    $roots = @(Get-ChildItem -Path $env:USERPROFILE -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like 'OneDrive*' } | Sort-Object Name)
    foreach ($root in $roots) {
        return (Join-Path $root.FullName 'CopiasNube')
    }
    return $null
}

function Register-BackupTask {
    <# Registra la tarea diaria que ejecuta este mismo script en modo -Run. #>
    param([Parameter(Mandatory = $true)][string]$PassFile)
    if (-not (Test-Path -LiteralPath $PassFile)) { throw ('No existe la frase de paso guardada: ' + $PassFile) }
    $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Run -DataDir "' + $DataDir + '" -Keep ' + $Keep + ' -PassphraseFile "' + $PassFile + '"'
    if ($Destino) { $arguments = $arguments + ' -Destino "' + $Destino + '"' }
    $action = New-ScheduledTaskAction -Execute $powershellExe -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Daily -At $At
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Hours 2)
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force `
        -Description 'Respaldo cifrado diario de Nube Privada' | Out-Null
    Add-BackupLog ('Tarea programada ' + $taskName + ' registrada para las ' + $At + ' (usuario ' + $identity + ').')
}

# --- Modo: quitar la tarea --------------------------------------------------
if ($Uninstall) {
    try {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
        Write-NpOk ('Tarea ' + $taskName + ' eliminada. La frase de paso guardada se conserva en ' + $passFileDefault)
    } catch {
        Write-NpInfo ('La tarea ' + $taskName + ' no existe.')
    }
    exit 0
}

# --- Modo: ejecucion desatendida (lo llama el Programador de tareas) --------
if ($Run) {
    try {
        if (-not $PassphraseFile) { $PassphraseFile = $passFileDefault }
        $plain = Get-PlainPassphrase -Path $PassphraseFile
        Add-BackupLog '=== Respaldo programado ==='
        $file = Invoke-BackupOnce -Plain $plain
        Add-BackupLog ('Respaldo completado: ' + $file)
        exit 0
    } catch {
        Add-BackupLog ('ERROR: ' + $_.Exception.Message)
        exit 1
    }
}

# --- Modo: solo (re)instalar la tarea ---------------------------------------
if ($RegisterOnly) {
    Ensure-BackupDir
    if (-not $PassphraseFile) { $PassphraseFile = $passFileDefault }
    if (-not (Test-Path -LiteralPath $PassphraseFile)) {
        throw ('No existe la frase de paso guardada: ' + $PassphraseFile + '. Ejecute el script sin -RegisterOnly para configurarla.')
    }
    if (-not $Destino) { $Destino = Get-AutoDestino }
    Register-BackupTask -PassFile $PassphraseFile
    Write-NpOk ('Tarea ' + $taskName + ' registrada.')
    if ($Destino) { Write-NpInfo ('Destino de las copias: ' + $Destino) }
    Write-NpInfo ('Registro: ' + $LogFile)
    $info = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue
    if ($info -and $info.NextRunTime) { Write-NpInfo ('Proxima ejecucion: ' + $info.NextRunTime) }
    exit 0
}

# --- Modo: configuracion completa -------------------------------------------
Ensure-BackupDir
if (-not $Destino) {
    $Destino = Get-AutoDestino
    if ($Destino) { Write-NpInfo ('Destino detectado: ' + $Destino) }
}
if (-not $Destino) {
    throw 'No se encontro una carpeta de OneDrive. Indique una con -Destino "<carpeta>" (idealmente de OneDrive o un disco externo).'
}
if (-not (Test-Path -LiteralPath $Destino)) {
    New-Item -ItemType Directory -Path $Destino -Force | Out-Null
    Write-NpInfo ('Creada la carpeta de destino: ' + $Destino)
}
if ($Destino -notmatch '(?i)onedrive') {
    Write-NpWarn 'El destino no parece estar en OneDrive; use una carpeta sincronizada o un disco externo.'
}

Write-NpInfo ('DataDir : ' + $DataDir)
Write-NpInfo ('Destino : ' + $Destino)
Write-NpInfo ('Carpeta local de respaldos: ' + $backupDir)
Write-NpWarn 'Guarde la frase de paso en un lugar seguro: sin ella los respaldos no se pueden restaurar.'

$plain = Read-NpSecretTwice -Prompt 'Frase de paso del respaldo' -MinLength 12
Save-DpapiPassphrase -Plain $plain -Path $passFileDefault
Write-NpOk ('Frase de paso guardada cifrada con DPAPI: ' + $passFileDefault)
Write-NpInfo 'Solo la cuenta de Windows actual puede descifrarla (si se recrea el usuario, vuelva a configurar).'

if (-not $NoBackup) {
    $file = Invoke-BackupOnce -Plain $plain
    Write-NpOk ('Primer respaldo creado y verificado: ' + $file)
}

if (-not $NoTask) {
    Register-BackupTask -PassFile $passFileDefault
    Write-NpOk ('Tarea ' + $taskName + ' programada diariamente a las ' + $At)
}

Write-Host ''
Write-NpOk 'Configuracion de respaldos completada.'
Write-NpInfo ('Registro de respaldos: ' + $LogFile)
Write-NpInfo ('Conservar: ' + $Keep + ' respaldos (local y destino).')
if ($Destino) { Write-NpInfo ('Copia externa en: ' + $Destino) }
Write-NpInfo ('Para probar ahora: Start-ScheduledTask -TaskName "' + $taskName + '"')
Write-NpInfo ('Para quitarla: ' + $PSCommandPath + ' -Uninstall')
exit 0
