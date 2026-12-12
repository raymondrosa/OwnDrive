# Publicar OwnDrive en GitHub

Esta guía asume que ya revisaste que el repositorio no contiene datos privados.

## Antes de publicar

1. **No publiques el directorio de datos.** Los datos reales viven en
   `%LOCALAPPDATA%\NubePrivada`, no en el repositorio. El `.gitignore` excluye certificados,
   llaves, respaldos y logs, pero revísalo igualmente.
2. **Rutas y nombres de ejemplo.** Los documentos usan `MI-SERVIDOR`, `mi-servidor`,
   `C:\Users\TuUsuario`, `192.168.1.10` y similares. Adapta las instrucciones a tu red.
3. **Verifica que no queden datos personales:**

   ```powershell
   Get-ChildItem -Recurse -File | Select-String -Pattern 'PRIVATE KEY|\.npbackup|session\.json|192\.168\.40\.' -List
   ```

   No debe aparecer nada sensible. (Los ejemplos `192.168.1.x` y las contraseñas de prueba de
   `tests/` son ficticios.)
4. **Revisa el estado del proyecto:** `npm test` debe pasar.

## Copia fuera de OneDrive (recomendado)

Git dentro de una carpeta sincronizada por OneDrive puede corromperse o generar conflictos.
Copia el proyecto a una carpeta local normal antes de inicializar Git. `<ruta-del-proyecto>` es la carpeta donde tienes este repositorio (por ejemplo, dentro de OneDrive):

```powershell
robocopy "<ruta-del-proyecto>" "C:\Proyectos\NubePrivadaHarness" /E /XD node_modules .git
cd C:\Proyectos\NubePrivadaHarness
```

## Crear el repositorio

1. En <https://github.com/new> crea un repositorio **público** llamado, por ejemplo,
   `owndrive` o `nube-privada`.
2. **No** marques “Add a README”, “Add .gitignore” ni “Choose a license”: ya están en el
   proyecto.
3. Comprueba que el nombre no esté registrado por otro producto; si lo está, usa otro nombre
   para el repositorio.

## Opción A: GitHub Desktop (más fácil)

1. Instala [GitHub Desktop](https://desktop.github.com/).
2. *File → Add local repository* y elige `C:\Proyectos\NubePrivadaHarness`.
3. Si pregunta por inicializar un repositorio, acepta.
4. *Publish repository* → desmarca “Keep this code private” → publica.

## Opción B: Git por línea de comandos

```powershell
winget install --id Git.Git -e
cd C:\Proyectos\NubePrivadaHarness
git init
git add .
git status
```

Revisa que `git status` **no** incluya `nube.db`, certificados, `.npbackup`, logs ni la
carpeta de datos. Después:

```powershell
git commit -m "Initial commit: OwnDrive"
git branch -M main
git remote add origin https://github.com/TU-USUARIO/owndrive.git
git push -u origin main
```

La autenticación se abre en el navegador (Git Credential Manager) o usa un token personal.

## Después de publicar

- Activa *Security → Report a vulnerability* (GitHub Security Advisories).
- Añade descripción, topics (`self-hosted`, `cloud-storage`, `nodejs`, `sqlite`) y una
  licencia visible.
- Comprueba que la pestaña **Actions** ejecute el CI.
- Crea un *release* `v1.0.0` si quieres distribuir un ZIP del código.
- Nunca subas el `dataDir` real ni uses el repositorio público para guardar respaldos.

## Licencia y créditos

El proyecto se publica bajo licencia MIT (ver `LICENSE`). Puedes cambiar el titular de los
derechos en ese archivo si lo deseas.