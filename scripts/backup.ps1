# =============================================================================
# scripts/backup.ps1
# Copia de seguridad cifrada de Nube Privada.
#
# Llama a:  node server\cli.js backup --out <dataDir>\backups\nube-YYYYMMDD-HHmmss.npbackup
# La frase de paso se pide por consola (sin eco) y se envía por STDIN; nunca se
# pasa por la línea de comandos ni queda en el historial.
#
# - Rota las copias locales: conserva las 7 más recientes (parámetro -Keep).
# - Con -Destino copia el archivo a otra ubicación (OneDrive, disco externo...).
# - Avisa de que el respaldo está cifrado: sin la frase de paso no se puede
#   restaurar.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1
#   powershell ... -File scripts\backup.ps1 -Destino "D:\Copias"
#   powershell ... -File scripts\backup.ps1 -Destino "$env:USERPROFILE\OneDrive\CopiasNube" -Keep 10
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [string]$Destino,
    [int]$Keep = 7
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$DataDir = Resolve-NpDataDir -DataDir $DataDir
$node = Get-NpNodePath -RepositoryRoot $repo
$cli = Join-Path $repo 'server\cli.js'

if (-not (Test-Path -LiteralPath $cli)) {
    throw ('Falta ' + $cli + '. El repositorio está incompleto.')
}
if ($Keep -lt 1) {
    throw 'El parámetro -Keep debe ser al menos 1.'
}

$backupDir = Join-Path $DataDir 'backups'
if (-not (Test-Path -LiteralPath $backupDir)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

Write-NpInfo 'El respaldo se cifra con la frase de paso que escriba a continuación.'
Write-NpWarn 'Guarde esa frase en un lugar seguro: sin ella el respaldo NO se puede restaurar.'

$passphrase = Read-NpSecretTwice -Prompt 'Frase de paso del respaldo' -MinLength 12

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outFile = Join-Path $backupDir ('nube-' + $stamp + '.npbackup')

$previousDataDir = $env:NP_DATA_DIR
$previousEncoding = $OutputEncoding
try {
    $env:NP_DATA_DIR = $DataDir
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $passphrase | & $node $cli backup --out $outFile
    $code = $LASTEXITCODE
} finally {
    $passphrase = $null
    $env:NP_DATA_DIR = $previousDataDir
    $OutputEncoding = $previousEncoding
}

if ($code -ne 0) {
    throw ('"server\cli.js backup" falló con código ' + $code + '.')
}
if (-not (Test-Path -LiteralPath $outFile)) {
    throw ('El respaldo no se creó: ' + $outFile)
}
$sizeMb = [Math]::Round((Get-Item -LiteralPath $outFile).Length / 1MB, 2)
Write-NpOk ('Respaldo creado: ' + $outFile + ' (' + $sizeMb + ' MB)')

# --- Rotación de copias locales --------------------------------------------
$copies = @(Get-ChildItem -LiteralPath $backupDir -Filter 'nube-*.npbackup' -File |
    Sort-Object LastWriteTime -Descending)
if ($copies.Count -gt $Keep) {
    $obsolete = $copies[$Keep..($copies.Count - 1)]
    foreach ($file in $obsolete) {
        Remove-Item -LiteralPath $file.FullName -Force
    }
    Write-NpInfo ('Rotación: se conservan ' + $Keep + ' respaldos; eliminados ' + $obsolete.Count + '.')
} else {
    Write-NpInfo ('Hay ' + $copies.Count + ' respaldo(s); el límite es ' + $Keep + '.')
}

# --- Copia externa opcional ------------------------------------------------
if ($Destino) {
    if (-not (Test-Path -LiteralPath $Destino)) {
        New-Item -ItemType Directory -Path $Destino -Force | Out-Null
    }
    $target = Join-Path $Destino ([System.IO.Path]::GetFileName($outFile))
    Copy-Item -LiteralPath $outFile -Destination $target -Force
    $targetSizeMb = [Math]::Round((Get-Item -LiteralPath $target).Length / 1MB, 2)
    Write-NpOk ('Copia externa: ' + $target + ' (' + $targetSizeMb + ' MB)')
    if ($Destino -notmatch '(?i)onedrive') {
        Write-NpInfo 'Sugerencia: use una carpeta de OneDrive o un disco externo como -Destino.'
    }
}

Write-Host ''
Write-NpWarn 'Recuerde: el respaldo está CIFRADO. Sin la frase de paso no hay forma de recuperarlo.'
Write-NpInfo ('Puede comprobar los respaldos con: Get-ChildItem "' + $backupDir + '"')
exit 0
