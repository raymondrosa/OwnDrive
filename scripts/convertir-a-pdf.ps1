# =============================================================================
# scripts/convertir-a-pdf.ps1
# Convierte un documento (Word/Excel/PowerPoint/OpenDocument) a PDF para la
# vista previa del panel. Lo invoca el servidor como proceso hijo.
#
# Orden de preferencia:
#   1) LibreOffice headless (si esta instalado en el equipo).
#   2) Microsoft Office via COM (Word / Excel / PowerPoint, si estan instalados).
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\convertir-a-pdf.ps1 `
#       -In <documento> -Out <salida.pdf>
#
# Codigos de salida: 0 = OK, 2 = fallo de conversion, 3 = sin convertidor,
#                    4 = extension no soportada, 5 = uso incorrecto.
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$In,
    [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'

function Fail {
    param([int]$Code, [string]$Message)
    [Console]::Error.WriteLine($Message)
    exit $Code
}

function Release-ComObject {
    param($Object)
    if ($null -eq $Object) { return }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($Object) } catch { }
}

if (-not (Test-Path -LiteralPath $In)) { Fail 5 ('No existe el archivo de entrada: ' + $In) }
$inPath = [System.IO.Path]::GetFullPath($In)
$outPath = [System.IO.Path]::GetFullPath($Out)
$outDir = Split-Path -Path $outPath -Parent
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}
$extension = [System.IO.Path]::GetExtension($inPath).TrimStart('.').ToLowerInvariant()
if (-not $extension) { Fail 5 'El archivo de entrada no tiene extension.' }

# --- 1) LibreOffice headless -------------------------------------------------
$sofficeCandidates = @()
if ($env:ProgramFiles) { $sofficeCandidates += (Join-Path $env:ProgramFiles 'LibreOffice\program\soffice.exe') }
if (${env:ProgramFiles(x86)}) { $sofficeCandidates += (Join-Path ${env:ProgramFiles(x86)} 'LibreOffice\program\soffice.exe') }
$soffice = $null
foreach ($candidate in $sofficeCandidates) {
    if (Test-Path -LiteralPath $candidate) { $soffice = $candidate; break }
}
if ($soffice) {
    # Perfil de usuario aislado por conversion: evita que una instancia de
    # LibreOffice abierta por el usuario (o un proceso anterior) bloquee la
    # conversion y provoque esperas de decenas de segundos.
    $profileDir = Join-Path ([System.IO.Path]::GetTempPath()) ('np-lo-profile-' + [guid]::NewGuid().ToString('N'))
    $profileArg = '-env:UserInstallation=file:///' + ($profileDir -replace '\\', '/')
    try {
        & $soffice '--headless' '--norestore' $profileArg '--convert-to' 'pdf' '--outdir' $outDir $inPath | Out-Null
    } finally {
        Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    $produced = Join-Path $outDir ([System.IO.Path]::GetFileNameWithoutExtension($inPath) + '.pdf')
    if ((Test-Path -LiteralPath $produced) -and ((Get-Item -LiteralPath $produced).Length -gt 0)) {
        if ($produced -ne $outPath) { Move-Item -LiteralPath $produced -Destination $outPath -Force }
        exit 0
    }
    Fail 2 'LibreOffice no pudo generar el PDF.'
}

# --- 2) Microsoft Office por COM --------------------------------------------
$officeRoots = @()
if ($env:ProgramFiles) { $officeRoots += $env:ProgramFiles }
if (${env:ProgramFiles(x86)}) { $officeRoots += ${env:ProgramFiles(x86)} }
$officeFound = $false
foreach ($root in $officeRoots) {
    foreach ($exe in @('WINWORD.EXE', 'EXCEL.EXE', 'POWERPNT.EXE')) {
        if (Test-Path -LiteralPath (Join-Path $root ('Microsoft Office\root\Office16\' + $exe))) { $officeFound = $true; break }
    }
    if ($officeFound) { break }
}
if (-not $officeFound) {
    Fail 3 'No hay Microsoft Office ni LibreOffice instalados en el servidor.'
}

$app = $null
$doc = $null
$failure = $null
try {
    switch -Regex ($extension) {
        '^(doc|docx|docm|dot|dotx|rtf|odt)$' {
            $app = New-Object -ComObject Word.Application
            $app.Visible = $false
            $app.DisplayAlerts = 0
            $app.AutomationSecurity = 3
            $doc = $app.Documents.Open($inPath, $false, $true, $false)
            $doc.SaveAs([ref]$outPath, [ref]17)
            $doc.Close(0)
            Release-ComObject $doc
            $doc = $null
            $app.Quit()
            Release-ComObject $app
            $app = $null
        }
        '^(xls|xlsx|xlsm|xlsb|ods|csv)$' {
            $app = New-Object -ComObject Excel.Application
            $app.Visible = $false
            $app.DisplayAlerts = $false
            $app.AutomationSecurity = 3
            $doc = $app.Workbooks.Open($inPath, 0, $true)
            $doc.ExportAsFixedFormat(0, $outPath)
            $doc.Close($false)
            Release-ComObject $doc
            $doc = $null
            $app.Quit()
            Release-ComObject $app
            $app = $null
        }
        '^(ppt|pptx|pptm|pps|ppsx|odp)$' {
            $app = New-Object -ComObject PowerPoint.Application
            $app.DisplayAlerts = 1
            $doc = $app.Presentations.Open($inPath, $true, $false, $false)
            $doc.SaveAs($outPath, 32)
            $doc.Close()
            Release-ComObject $doc
            $doc = $null
            $app.Quit()
            Release-ComObject $app
            $app = $null
        }
        default { Fail 4 ('Extension no soportada para vista previa: ' + $extension) }
    }
} catch {
    $failure = $_.Exception.Message
} finally {
    try { if ($doc) { $doc.Close() } } catch { }
    try { if ($app) { $app.Quit() } } catch { }
    Release-ComObject $doc
    Release-ComObject $app
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
    [GC]::Collect()
}

if ($failure) { Fail 2 ('Fallo la conversion a PDF: ' + $failure) }
if (-not (Test-Path -LiteralPath $outPath)) { Fail 2 'No se genero el PDF.' }
if ((Get-Item -LiteralPath $outPath).Length -le 0) { Fail 2 'El PDF generado esta vacio.' }
exit 0