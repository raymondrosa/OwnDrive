# =============================================================================
# scripts/setup.ps1
# Instalación inicial de Nube Privada en este equipo (idempotente).
#
# Pasos:
#   1. Detecta Node (NP_NODE -> ruta DSH por defecto -> PATH).
#   2. Crea <dataDir> y sus subcarpetas (datos siempre fuera del repositorio).
#   3. Escribe config.json si no existe (puerto, publicBaseUrl con IP LAN, TLS).
#   4. Genera el certificado TLS autofirmado (make-cert.ps1).
#   5. Ejecuta "server\cli.js init" (llaves, base de datos y esquema).
#   6. Pide usuario administrador y contraseña (leída sin eco, enviada por stdin).
#   7. Abre el puerto en el firewall (perfil Privado) si hay permisos; si no,
#      imprime el comando. Si la red está marcada como Pública, el puerto no
#      será accesible desde otros equipos hasta cambiarla a Privada.
#   8. Muestra "cli.js info" y la URL del panel.
#   9. Ofrece instalar las tareas programadas (install-task.ps1), que se
#      ejecutan como el usuario actual al iniciar sesión y NO necesitan
#      administrador.
#
# Solo la regla de firewall requiere administrador; el resto no.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1
#   powershell ... -File scripts\setup.ps1 -DataDir D:\Nube -Port 8443 -AdminUser ana
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [int]$Port = 8443,
    [string]$AdminUser,
    [string]$ServerUrl,
    [switch]$SkipCert,
    [switch]$SkipFirewall,
    [switch]$SkipTask
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$DataDir = Resolve-NpDataDir -DataDir $DataDir
$node = Get-NpNodePath -RepositoryRoot $repo
$cli = Join-Path $repo 'server\cli.js'
$env:NP_DATA_DIR = $DataDir

Write-NpInfo ('Repositorio : ' + $repo)
Write-NpInfo ('Node        : ' + $node)
Write-NpInfo ('dataDir     : ' + $DataDir)

if (-not (Test-Path -LiteralPath $cli)) {
    throw ('Falta ' + $cli + '. El repositorio está incompleto: hable con el responsable del proyecto.')
}

# --- 1. Directorios ---------------------------------------------------------
$directories = @('certs', 'logs', 'run', 'backups', 'sync')
if (-not (Test-Path -LiteralPath $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
foreach ($name in $directories) {
    $target = Join-Path $DataDir $name
    if (-not (Test-Path -LiteralPath $target)) {
        New-Item -ItemType Directory -Path $target -Force | Out-Null
    }
}
Write-NpOk ('Directorios preparados en ' + $DataDir)

# --- 2. config.json ---------------------------------------------------------
$configPath = Join-Path $DataDir 'config.json'
$lanIp = Get-NpLanIp
if (-not $ServerUrl) {
    if ($lanIp) {
        $ServerUrl = 'https://' + $lanIp + ':' + $Port
    } else {
        $ServerUrl = 'https://localhost:' + $Port
    }
}
$ServerUrl = $ServerUrl.TrimEnd('/')

if (-not (Test-Path -LiteralPath $configPath)) {
    $config = [ordered]@{
        instanceName  = 'Nube Privada'
        host          = '0.0.0.0'
        port          = $Port
        publicBaseUrl = $ServerUrl
        tls           = [ordered]@{
            enabled = $true
        }
    }
    Write-NpJsonFile -Path $configPath -Object $config
    Write-NpOk ('config.json creado: ' + $configPath)
} else {
    Write-NpOk ('config.json ya existe: ' + $configPath)
    $existing = Get-NpConfig -DataDir $DataDir
    if ($existing -and $existing.publicBaseUrl) {
        $ServerUrl = ([string]$existing.publicBaseUrl).TrimEnd('/')
    }
    if ($existing -and $existing.port) {
        $Port = [int]$existing.port
    }
}

# --- 3. Certificado TLS ----------------------------------------------------
if ($SkipCert) {
    Write-NpWarn 'Se omite la generación del certificado (-SkipCert).'
} else {
    Write-NpInfo 'Generando certificado TLS autofirmado...'
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'make-cert.ps1') -DataDir $DataDir
    if ($LASTEXITCODE -ne 0) {
        throw ('make-cert.ps1 falló con código ' + $LASTEXITCODE + '.')
    }
}

# --- 4. Inicializar llaves / base de datos ---------------------------------
Write-NpInfo 'Inicializando llaves maestras, base de datos y esquema...'
$initCode = Invoke-NpNodeCli -DataDir $DataDir -RepositoryRoot $repo -CliArguments @('init')
if ($initCode -ne 0) {
    throw ('"server\cli.js init" falló con código ' + $initCode + '.')
}

# --- 4b. Endurecer ACL: solo este usuario puede leer llaves y certificados --
# (el servidor y el agente se ejecutan como este usuario; ver docs/SEGURIDAD.md)
try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $secDirGrant = $identity + ':(OI)(CI)F'
    $secFileGrant = $identity + ':F'
    foreach ($dir in @((Join-Path $DataDir 'keys'), (Join-Path $DataDir 'certs'))) {
        if (Test-Path -LiteralPath $dir) {
            & icacls.exe $dir /inheritance:r /grant:r $secDirGrant | Out-Null
        }
    }
    foreach ($file in @(
            (Join-Path $DataDir 'keys\master.key'),
            (Join-Path $DataDir 'certs\server.pfx'),
            (Join-Path $DataDir 'certs\server.pfx.pass'))) {
        if (Test-Path -LiteralPath $file) {
            & icacls.exe $file /inheritance:r /grant:r $secFileGrant | Out-Null
        }
    }
    Write-NpOk 'Permisos restringidos a tu usuario en keys\ y certs\ (ACL).'
} catch {
    Write-NpWarn ('No se pudieron restringir las ACL de keys\/certs\: ' + $_.Exception.Message)
    Write-NpWarn 'Revise los permisos manualmente: solo tu usuario debe leer keys\ y certs\.'
}

# --- 5. Usuario administrador ---------------------------------------------
if (-not $AdminUser) {
    $AdminUser = Read-Host 'Usuario administrador (minúsculas, 3-32 caracteres)'
}
$AdminUser = $AdminUser.Trim().ToLowerInvariant()
if (-not $AdminUser) {
    throw 'El usuario administrador no puede estar vacío.'
}
$adminPassword = $null
if (-not [Console]::IsInputRedirected) {
    $adminPassword = Read-NpSecretTwice -Prompt ('Contraseña para ' + $AdminUser) -MinLength 12
}
if ($adminPassword) {
    $createCode = Invoke-NpNodeCli -DataDir $DataDir -RepositoryRoot $repo -CliArguments @('create-user', '--username', $AdminUser, '--admin') -StandardInput $adminPassword
    $adminPassword = $null
    if ($createCode -eq 0) {
        Write-NpOk ('Usuario administrador "' + $AdminUser + '" creado.')
    } else {
        Write-NpWarn ('No se pudo crear "' + $AdminUser + '" (código ' + $createCode + '). Si ya existía, cambie su contraseña con:')
        Write-Host ('  ' + $node + ' ' + $cli + ' reset-password --username ' + $AdminUser)
    }
} else {
    Write-NpWarn 'Sin consola interactiva: usuario administrador no creado. Créelo después con:'
    Write-Host ('  ' + $node + ' ' + $cli + ' create-user --username ' + $AdminUser + ' --admin')
}

# --- 6. Firewall ------------------------------------------------------------
# Perfil Privado: la regla NO se abre en redes Públicas (cafeterías, aeropuertos,
# redes desconocidas). Si la red de casa/oficina está marcada como Pública hay
# que cambiarla a Privada para que otros equipos puedan acceder.
$ruleName = 'Nube Privada (TCP ' + $Port + ')'
$firewallProfile = 'Private'
if ($SkipFirewall) {
    Write-NpWarn 'Se omite la regla de firewall (-SkipFirewall).'
} elseif (Test-NpAdmin) {
    $existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
    if ($existingRule) {
        Write-NpOk ('La regla de firewall ya existe: ' + $ruleName)
    } else {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile $firewallProfile -ErrorAction Stop | Out-Null
        Write-NpOk ('Regla de firewall creada (perfil ' + $firewallProfile + '): ' + $ruleName)
    }
    Write-NpWarn 'Si tu red está marcada como Pública en Windows, cámbiala a Privada o el puerto no será accesible desde otros equipos.'
} else {
    Write-NpWarn 'Sin permisos de administrador: el puerto no se abrió en el firewall.'
    Write-NpInfo 'Abra una consola de PowerShell COMO ADMINISTRADOR y ejecute:'
    Write-Host ('  New-NetFirewallRule -DisplayName "' + $ruleName + '" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ' + $Port + ' -Profile ' + $firewallProfile)
    Write-NpWarn 'Si tu red está marcada como Pública, cámbiala a Privada o el puerto no será accesible desde otros equipos.'
}

# --- 7. Configuración del agente de sincronización -------------------------
$syncConfigPath = Join-Path $DataDir 'sync\config.json'
if (-not (Test-Path -LiteralPath $syncConfigPath)) {
    $syncConfig = [ordered]@{
        serverUrl  = $ServerUrl
        localDir   = (Join-Path $env:USERPROFILE 'NubePrivada')
        deviceName = $env:COMPUTERNAME
        caFile     = (Join-Path $DataDir 'certs\server.crt')
        intervalSec = 60
        excludes   = @(
            '.np-tmp',
            '*.np-tmp',
            '~$*',
            '*.tmp',
            '*.part',
            'desktop.ini',
            '.DS_Store',
            'thumbs.db',
            '.git',
            'node_modules',
            '$RECYCLE.BIN',
            'System Volume Information'
        )
    }
    Write-NpJsonFile -Path $syncConfigPath -Object $syncConfig
    Write-NpOk ('Configuración del agente creada: ' + $syncConfigPath)
} else {
    Write-NpOk ('Configuración del agente ya existe: ' + $syncConfigPath)
}

# --- 8. Información de la instancia ---------------------------------------
Write-NpInfo 'Información de la instancia:'
$infoCode = Invoke-NpNodeCli -DataDir $DataDir -RepositoryRoot $repo -CliArguments @('info')
if ($infoCode -ne 0) {
    Write-NpWarn ('"server\cli.js info" devolvió el código ' + $infoCode + '.')
}

# --- 9. Resumen -------------------------------------------------------------
Write-Host ''
Write-NpOk 'Instalación base completada.'
Write-Host ('  URL local   : https://localhost:' + $Port + '/')
Write-Host ('  URL LAN     : ' + $ServerUrl + '/')
Write-Host ('  dataDir     : ' + $DataDir)
Write-Host ('  Certificado : ' + (Join-Path $DataDir 'certs\server.crt'))
Write-NpInfo 'Confíe en el certificado (usuario actual), una sola vez:'
Write-Host ('  Import-Certificate -FilePath "' + (Join-Path $DataDir 'certs\server.crt') + '" -CertStoreLocation "Cert:\CurrentUser\Root"')
Write-NpInfo ('Arranque el servidor con: powershell -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'start.ps1') + '"')
Write-NpInfo 'Firewall: la regla se creó para el perfil Privado. Si tu red está marcada como Pública, cámbiala a Privada o el puerto no será accesible desde otros equipos.'
Write-NpInfo 'Tareas programadas: se ejecutan como el usuario actual al iniciar sesión y NO requieren administrador (el servidor necesita leer keys\master.key y certs\server.pfx, que son de este usuario).'

# --- 10. Tareas programadas -------------------------------------------------
if (-not $SkipTask) {
    $answer = Read-Host '¿Instalar las tareas programadas (servidor al iniciar el equipo + agente al iniciar sesión)? [s/N]'
    if ($answer -match '^(s|si|sí|y|yes)$') {
        & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-task.ps1') -DataDir $DataDir
        if ($LASTEXITCODE -ne 0) {
            Write-NpWarn 'Alguna tarea no pudo instalarse. Revise los mensajes anteriores.'
        }
    } else {
        Write-NpInfo ('Puede instalarlas cuando quiera con: ' + (Join-Path $PSScriptRoot 'install-task.ps1'))
    }
}

Write-NpInfo 'Siguiente paso: login del agente de sync (node sync\sync-agent.js login) o abrir el panel en el navegador.'
exit 0
