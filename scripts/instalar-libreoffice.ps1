# =============================================================================
# scripts/instalar-libreoffice.ps1
# Instala LibreOffice en el servidor para habilitar las vistas previas de
# Word, Excel y PowerPoint (el servidor lo usa en segundo plano para convertir
# esos documentos a PDF).
#
# - Comprueba si ya esta instalado.
# - Si hace falta, se eleva a administrador (UAC) y usa winget.
# - Si winget no esta disponible, abre la pagina oficial de descarga.
#
# Uso (en el servidor):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\instalar-libreoffice.ps1
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

function Test-LibreOffice {
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'LibreOffice\program\soffice.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'LibreOffice\program\soffice.exe') }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    return $null
}

$installed = Test-LibreOffice
if ($installed) {
    Write-Host ('[OK] LibreOffice ya esta instalado: ' + $installed)
    Write-Host 'No hace falta reiniciar el servidor; la proxima vista previa lo usara automaticamente.'
    exit 0
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host 'Se necesita permiso de administrador. Abriendo la ventana de instalacion...'
    $arguments = @(
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', ('"' + $PSCommandPath + '"')
    )
    $elevated = Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    if (Test-LibreOffice) {
        Write-Host '[OK] LibreOffice se instalo correctamente.'
        exit 0
    }
    Write-Host '[!] La instalacion no termino. Puedes descargarlo manualmente desde https://es.libreoffice.org/descarga/'
    exit 1
}

$winget = Get-Command winget -ErrorAction SilentlyContinue
if ($winget) {
    Write-Host 'Instalando LibreOffice con winget (puede tardar varios minutos)...'
    & $winget.Source install --id TheDocumentFoundation.LibreOffice --exact --silent `
        --accept-package-agreements --accept-source-agreements
    $installed = Test-LibreOffice
    if ($installed) {
        Write-Host ('[OK] LibreOffice instalado: ' + $installed)
        Write-Host 'No hace falta reiniciar el servidor; la proxima vista previa lo usara automaticamente.'
        exit 0
    }
    Write-Host '[!] winget no pudo instalar LibreOffice. Se abrira la pagina de descarga.'
} else {
    Write-Host '[!] winget no esta disponible en este equipo. Se abrira la pagina de descarga.'
}

Start-Process 'https://es.libreoffice.org/descarga/'
Write-Host 'Descarga el instalador de Windows x64, ejecutalo con las opciones por defecto y vuelve a probar la vista previa.'
exit 2
