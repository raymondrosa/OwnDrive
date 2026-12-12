# =============================================================================
# scripts/migrar-destino.ps1
# Instalador de escritorio: migra una instancia de Nube Privada a ESTE equipo
# desde un paquete en USB (proyecto + respaldo .npbackup).
#
# Lo normal es ejecutarlo con Migrar.bat desde la raiz del paquete:
#   powershell -NoProfile -ExecutionPolicy Bypass -File <USB>\NubePrivadaHarness\scripts\migrar-destino.ps1 -UsbRoot <USB>\
#
# Hace todo sin privilegios de administrador (salvo el acceso de red, que se
# hace aparte con PermitirAccesoRed.bat):
#   1. Comprueba la USB y Node.
#   2. Copia el programa a C:\NubePrivadaHarness (o al perfil si no se puede).
#   3. Aparta la carpeta de datos anterior (no la borra).
#   4. Restaura el respaldo cifrado (pide la frase de paso).
#   5. Genera el certificado TLS de este equipo y lo importa para el usuario.
#   6. Fija publicBaseUrl con el NOMBRE del equipo.
#   7. Verifica la auditoria, arranca el servidor e instala la tarea al iniciar sesion.
#
# -DryRun: solo comprueba y muestra lo que haria, sin escribir nada.
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$UsbRoot,
    [string]$NodePath,
    [string]$InstallRoot,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Show-Step {
    param([string]$Text)
    Write-Host ''
    Write-Host ('== ' + $Text) -ForegroundColor Cyan
}
function Show-Ok { param([string]$Text) Write-Host ('   [OK] ' + $Text) -ForegroundColor Green }
function Show-Info { param([string]$Text) Write-Host ('   ' + $Text) }
function Show-Warn { param([string]$Text) Write-Host ('   [AVISO] ' + $Text) -ForegroundColor Yellow }

try {
    if (-not $UsbRoot) {
        $UsbRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
    }
    $UsbRoot = [System.IO.Path]::GetFullPath($UsbRoot)
    if (-not $UsbRoot.EndsWith('\')) { $UsbRoot = $UsbRoot + '\' }
    $usbRepo = Join-Path $UsbRoot 'NubePrivadaHarness'

    Write-Host '=================================================='
    Write-Host ' Nube Privada - migrar a este equipo'
    Write-Host '=================================================='
    Write-Host ('USB   : ' + $UsbRoot)
    Write-Host ('Equipo: ' + $env:COMPUTERNAME)
    if ($DryRun) { Write-Host 'MODO SIMULACION: no se escribira nada.' -ForegroundColor Yellow }

    Show-Step 'Comprobar los archivos de la USB'
    if (-not (Test-Path -LiteralPath (Join-Path $usbRepo 'server\index.js'))) {
        throw 'No se encontro el proyecto en la USB (falta NubePrivadaHarness\server\index.js).'
    }
    $backups = @(Get-ChildItem -LiteralPath $UsbRoot -Filter '*.npbackup' -File -ErrorAction SilentlyContinue)
    if ($backups.Count -ne 1) {
        throw ('Se esperaba exactamente un archivo .npbackup en ' + $UsbRoot + ' y se encontraron ' + $backups.Count + '.')
    }
    $backup = $backups[0].FullName
    Show-Ok ('Respaldo: ' + $backups[0].Name + ' (' + [Math]::Round($backups[0].Length / 1MB, 2) + ' MB)')
    Show-Ok 'Proyecto encontrado en la USB'

    Show-Step 'Comprobar Node.js'
    $node = $null
    if ($NodePath) {
        $node = $NodePath
    } else {
        $cmd = Get-Command node -ErrorAction SilentlyContinue
        if ($cmd) { $node = $cmd.Source }
    }
    if (-not $node) {
        foreach ($candidate in @(
            (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
            (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
        )) {
            if (Test-Path -LiteralPath $candidate) { $node = $candidate; break }
        }
    }
    if (-not $node) {
        throw 'No se encontro Node.js. Instale Node 24 LTS desde https://nodejs.org, cierre esta ventana y repita.'
    }
    $nodeVersion = (& $node --version).Trim()
    Show-Ok ('Node ' + $nodeVersion + '  (' + $node + ')')
    $major = 0
    [void][int]::TryParse($nodeVersion.TrimStart('v').Split('.')[0], [ref]$major)
    if ($major -lt 22) {
        throw ('Node ' + $nodeVersion + ' es demasiado antiguo. Instale Node 24 LTS y repita.')
    }
    if ($major -ne 24) {
        Show-Warn ('El proyecto esta probado con Node 24; Node ' + $nodeVersion + ' podria no ser compatible.')
    }

    Show-Step 'Elegir donde instalar el programa'
    $dataDir = Join-Path $env:LOCALAPPDATA 'NubePrivada'
    if (-not $InstallRoot) {
        $InstallRoot = 'C:\NubePrivadaHarness'
        if (-not $DryRun) {
            try {
                if (-not (Test-Path -LiteralPath $InstallRoot)) {
                    New-Item -ItemType Directory -Path $InstallRoot -Force -ErrorAction Stop | Out-Null
                }
                $probe = Join-Path $InstallRoot ('.np-probe-' + [guid]::NewGuid().ToString('N'))
                Set-Content -LiteralPath $probe -Value 'ok' -ErrorAction Stop
                Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
            } catch {
                $InstallRoot = Join-Path $env:USERPROFILE 'NubePrivadaHarness'
                Show-Warn ('No se pudo usar C:\NubePrivadaHarness; se usara ' + $InstallRoot)
            }
        }
    }
    Show-Info ('Programa : ' + $InstallRoot)
    Show-Info ('Datos    : ' + $dataDir)
    if (Test-Path -LiteralPath $dataDir) {
        Show-Info 'Ya existe una carpeta de datos; se movera a un lado (no se borra).'
    } else {
        Show-Info 'No hay carpeta de datos previa.'
    }

    if ($DryRun) {
        Write-Host ''
        Write-Host 'Simulacion completada. Al ejecutar de verdad se haria:' -ForegroundColor Yellow
        Write-Host ('  1) copiar el programa a ' + $InstallRoot)
        Write-Host ('  2) mover la carpeta de datos actual (si existe) a ' + $dataDir + '.viejo-<fecha>')
        Write-Host ('  3) restaurar ' + $backups[0].Name + ' en ' + $dataDir)
        Write-Host '  4) generar e importar el certificado TLS de este equipo'
        Write-Host ('  5) fijar la URL publica https://' + $env:COMPUTERNAME + ':8443')
        Write-Host '  6) verificar la auditoria, arrancar el servidor e instalar la tarea al iniciar sesion'
        exit 0
    }

    Show-Step 'Copiar el programa a este equipo'
    if (-not (Test-Path -LiteralPath $InstallRoot)) {
        New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $usbRepo '*') -Destination $InstallRoot -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $InstallRoot 'server\index.js'))) {
        throw 'La copia del programa fallo.'
    }
    Show-Ok ('Programa copiado en ' + $InstallRoot)

    Show-Step 'Preparar la carpeta de datos'
    if (Test-Path -LiteralPath $dataDir) {
        $asideName = 'NubePrivada.viejo-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        Rename-Item -LiteralPath $dataDir -NewName $asideName -ErrorAction Stop
        Show-Ok ('Carpeta anterior apartada: ' + (Join-Path (Split-Path $dataDir -Parent) $asideName))
    } else {
        Show-Ok 'Sin datos previos'
    }

    Show-Step 'Autodiagnostico de Node con la base de datos'
    $smoke = Join-Path $env:TEMP ('np-smoke-' + [guid]::NewGuid().ToString('N'))
    & $node (Join-Path $InstallRoot 'server\cli.js') init --data-dir $smoke | Out-Null
    $smokeCode = $LASTEXITCODE
    Remove-Item -LiteralPath $smoke -Recurse -Force -ErrorAction SilentlyContinue
    if ($smokeCode -ne 0) {
        throw ('Node ' + $nodeVersion + ' no pudo abrir la base de datos del proyecto. Instale Node 24 LTS y repita.')
    }
    Show-Ok 'Node compatible con node:sqlite'

    Show-Step 'Restaurar el respaldo cifrado'
    Write-Host '   Teclee la FRASE DE PASO del respaldo cuando la pida (no se muestra).' -ForegroundColor Yellow
    & $node (Join-Path $InstallRoot 'server\cli.js') restore --in $backup --data-dir $dataDir
    $restoreCode = $LASTEXITCODE
    if ($restoreCode -ne 0) {
        try {
            if (Test-Path -LiteralPath $dataDir) {
                $badName = 'NubePrivada.fallido-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
                Rename-Item -LiteralPath $dataDir -NewName $badName -ErrorAction SilentlyContinue
            }
        } catch { }
        throw 'La restauracion fallo: frase de paso incorrecta o respaldo danado. Repita Migrar.bat.'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $dataDir 'nube.db'))) {
        throw 'La restauracion no dejo una base de datos en la carpeta de datos.'
    }
    Show-Ok 'Datos restaurados'

    Show-Step 'Generar el certificado TLS de este equipo'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallRoot 'scripts\make-cert.ps1') -DataDir $dataDir -Force | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw 'No se pudo generar el certificado (scripts\make-cert.ps1).'
    }
    Show-Ok 'Certificado generado'

    Show-Step 'Confiar en el certificado en este equipo'
    $crtPath = Join-Path $dataDir 'certs\server.crt'
    Import-Certificate -FilePath $crtPath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
    Show-Ok 'Certificado importado (usuario actual)'

    Show-Step 'Fijar la direccion publica del servidor'
    $configPath = Join-Path $dataDir 'config.json'
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $port = 8443
    if ($config.port) { $port = [int]$config.port }
    $config.publicBaseUrl = 'https://' + $env:COMPUTERNAME + ':' + $port
    $configJson = $config | ConvertTo-Json -Depth 8
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($configPath, $configJson, $utf8NoBom)
    Show-Ok ('URL publica: ' + $config.publicBaseUrl)

    Show-Step 'Verificar la cadena de auditoria'
    & $node (Join-Path $InstallRoot 'server\cli.js') audit-verify
    if ($LASTEXITCODE -eq 2) {
        Show-Warn 'La cadena de auditoria no verifica. Revise antes de seguir.'
    }

    Show-Step 'Arrancar el servidor'
    $inUse = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    if ($inUse.Count -gt 0) {
        throw ('El puerto ' + $port + ' ya esta en uso por otro programa. Cierrelo (o reinicie el equipo) y repita.')
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallRoot 'scripts\start.ps1') -TimeoutSec 60
    if ($LASTEXITCODE -ne 0) {
        throw ('El servidor no arranco. Revise ' + (Join-Path $dataDir 'logs\server.err.log') + ' y ' + (Join-Path $dataDir 'logs\server.out.log') + '.')
    }
    Show-Ok 'Servidor en ejecucion'

    Show-Step 'Programar el arranque al iniciar sesion'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallRoot 'scripts\install-task.ps1') -OnlyServer -DataDir $dataDir | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Show-Warn 'No se pudo instalar la tarea programada; arranque el servidor con Iniciar.bat.'
    } else {
        Show-Ok 'Tarea NubePrivada-Server instalada (al iniciar sesion)'
    }

    Write-Host ''
    Write-Host '==================================================' -ForegroundColor Green
    Write-Host ' Migracion completada' -ForegroundColor Green
    Write-Host '==================================================' -ForegroundColor Green
    Write-Host ('Abra: https://' + $env:COMPUTERNAME + ':' + $port)
    Write-Host ('Datos: ' + $dataDir)
    Write-Host ''
    Write-Host 'Acceso desde otros equipos de la casa:' -ForegroundColor Yellow
    Write-Host '  1) Ejecute PermitirAccesoRed.bat (en esta USB) y acepte el aviso de administrador.'
    Write-Host '  2) En la laptop: copie el NUEVO server.crt desde la carpeta de datos de este equipo,'
    Write-Host '     importelo, actualice sync\config.json con esta URL y vuelva a sincronizar.'
    Write-Host ''
    Write-Host 'Deje este equipo encendido y con la sesion abierta, y no vuelva a arrancar' -ForegroundColor Yellow
    Write-Host 'el servidor en la laptop anterior.' -ForegroundColor Yellow
    exit 0
} catch {
    Write-Host ''
    Write-Host ('[ERROR] ' + $_.Exception.Message) -ForegroundColor Red
    Write-Host ''
    Write-Host 'La migracion se detuvo. No se borro la instancia anterior (queda en *.viejo-*).' -ForegroundColor Yellow
    exit 1
}
