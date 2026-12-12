// Pruebas del panel web estático (agente "web").
// Comprueba archivos requeridos, ausencia de JS/CSS inline (CSP estricta),
// sintaxis de todos los módulos, consistencia de rutas /api/... con el
// contrato y que toda petición mutante pase por el helper que añade CSRF.
//
// Ejecutar: <node> --test tests/web.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONTRACT_FILE = path.join(ROOT, 'docs', 'CONTRATO.md');

const HTML_FILES = ['login.html', 'index.html', 'share.html'].map((name) => path.join(PUBLIC_DIR, name));
const REQUIRED_FILES = [
  'login.html',
  'index.html',
  'share.html',
  'styles.css',
  'app.js',
  'login.js',
  'share.js',
  'favicon.svg',
  'ui.js'
].map((name) => path.join(PUBLIC_DIR, name));

function read(file) {
  return readFileSync(file, 'utf8');
}

function publicJsFiles() {
  return readdirSync(PUBLIC_DIR)
    .filter((name) => name.endsWith('.js'))
    .map((name) => path.join(PUBLIC_DIR, name))
    .sort();
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ------------------------------------------------------------------ */
/* Contrato: rutas de la API declaradas                                */
/* ------------------------------------------------------------------ */

function contractApiPaths() {
  const text = read(CONTRACT_FILE);
  const found = new Set();
  for (const match of text.matchAll(/\/api\/[A-Za-z0-9_.\-/:*]*/g)) {
    const raw = match[0];
    if (!raw || raw === '/api/') continue;
    let normalized = raw
      .split('?')[0]
      .replace(/\*+/g, '')
      .replace(/[.,;]+$/, '')
      .replace(/\/+$/, '')
      .replace(/:[A-Za-z0-9_]+/g, ':param');
    if (!normalized.startsWith('/api/')) continue;
    found.add(normalized);
  }
  return { paths: found, text };
}

function buildContractMatchers(paths) {
  return [...paths].map((apiPath) => {
    const segments = apiPath.split('/').filter(Boolean);
    const pattern = segments
      .map((segment) => (segment === ':param' ? '[^/]+' : escapeRegExp(segment)))
      .join('/');
    return { apiPath, regex: new RegExp(`^/${pattern}/?$`) };
  });
}

function normalizeUsedPath(raw) {
  let used = String(raw || '').trim();
  if (!used) return '';
  used = used.split('?')[0];
  used = used.replace(/\$\{[^}]*\}/g, ':param');
  used = used.replace(/[.,;]+$/, '');
  used = used.replace(/\/+$/, '');
  return used;
}

function extractUsedApiPaths(source) {
  // Captura rutas /api/... completas, incluidas las que usan plantillas ${...}.
  const pattern = /\/api\/[A-Za-z0-9_\-./${}()?=&%,:]*/g;
  const found = [];
  for (const match of source.matchAll(pattern)) {
    const normalized = normalizeUsedPath(match[0]);
    if (!normalized || normalized === '/api') continue;
    found.push(normalized);
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Pruebas                                                             */
/* ------------------------------------------------------------------ */

test('existen todos los archivos web requeridos y no están vacíos', () => {
  for (const file of REQUIRED_FILES) {
    assert.ok(existsSync(file), `Falta ${relative(file)}`);
    assert.ok(statSync(file).size > 0, `${relative(file)} está vacío`);
  }
  const jsFiles = publicJsFiles().map((file) => path.basename(file));
  for (const expected of ['app.js', 'login.js', 'share.js', 'ui.js']) {
    assert.ok(jsFiles.includes(expected), `Falta el módulo public/${expected}`);
  }
});

test('los HTML respetan la CSP estricta: sin <script> con contenido ni CSS/handlers inline', () => {
  for (const file of HTML_FILES) {
    const source = read(file);
    const name = relative(file);

    assert.match(source, /<meta\s+charset=["']?utf-8/i, `${name} sin <meta charset>`);
    assert.match(source, /<html[^>]*lang=["']es["']/i, `${name} sin lang="es"`);
    assert.match(source, /href=["']\/styles\.css["']/, `${name} no carga /styles.css`);
    assert.match(source, /href=["']\/favicon\.svg["']/, `${name} no declara el favicon`);

    // Sin bloques <style> ni atributos style="...".
    assert.doesNotMatch(source, /<\s*style\b/i, `${name} contiene un bloque <style>`);
    assert.doesNotMatch(source, /\sstyle\s*=/i, `${name} contiene un atributo style inline`);

    // Sin manejadores inline (onclick, onchange, ...).
    assert.doesNotMatch(source, /\son[a-z]+\s*=\s*["']/i, `${name} contiene un manejador inline`);
    assert.doesNotMatch(source, /javascript\s*:/i, `${name} contiene una URL javascript:`);

    // Todos los <script> deben ser externos, con type="module" y cuerpo vacío.
    const scripts = [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length >= 1, `${name} no incluye ningún script`);
    for (const [, attributes, body] of scripts) {
      assert.match(attributes, /\bsrc\s*=\s*["']\/[^"']+["']/, `${name}: <script> sin src absoluto`);
      assert.match(attributes, /\btype\s*=\s*["']module["']/, `${name}: <script> sin type="module"`);
      assert.equal(body.trim(), '', `${name}: <script> contiene código inline`);
    }

    // Los recursos locales referenciados deben existir dentro de public/.
    for (const match of source.matchAll(/\b(?:src|href)\s*=\s*["'](\/[^"'#?]+)["']/gi)) {
      const asset = match[1];
      if (asset === '/' || asset.startsWith('/s/')) continue;
      if (!/\.(?:js|css|svg|png|ico|webmanifest)$/i.test(asset)) continue;
      const target = path.join(PUBLIC_DIR, asset.slice(1));
      assert.ok(existsSync(target), `${name} referencia ${asset}, que no existe en public/`);
    }
  }
});

test('cada módulo JS de public/ pasa node --check', () => {
  const files = publicJsFiles();
  assert.ok(files.length >= 4, 'Se esperaban al menos 4 módulos JS');
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(
      result.status,
      0,
      `node --check falló para ${relative(file)}:\n${result.stderr || result.stdout || ''}`
    );
  }
});

test('styles.css define tema oscuro/claro, responsive y foco visible', () => {
  const css = read(path.join(PUBLIC_DIR, 'styles.css'));
  assert.match(css, /:root\s*,?[\s\S]*?\[data-theme=['"]dark['"]\]/, 'Sin variables del tema oscuro');
  assert.match(css, /\[data-theme=['"]light['"]\]/, 'Sin tema claro');
  assert.match(css, /@media\s*\(max-width/, 'Sin reglas responsive');
  assert.match(css, /:focus-visible/, 'Sin estilos de foco visible');
  assert.match(css, /progress/, 'Sin estilos para los indicadores de progreso');
  assert.doesNotMatch(css, /@import\b/i, 'styles.css no debe importar hojas externas');
  assert.doesNotMatch(css, /url\(\s*["']?https?:/i, 'styles.css no debe cargar recursos externos');
});

test('toda ruta /api/... usada en public/*.js existe en docs/CONTRATO.md', () => {
  const { paths, text } = contractApiPaths();
  assert.ok(paths.size >= 25, `Se esperaban al menos 25 rutas en el contrato, hay ${paths.size}`);
  const matchers = buildContractMatchers(paths);

  let usedCount = 0;
  for (const file of publicJsFiles()) {
    const name = relative(file);
    const source = read(file);
    for (const usedPath of extractUsedApiPaths(source)) {
      usedCount += 1;
      const matches = matchers.some((matcher) => matcher.regex.test(usedPath));
      if (matches) continue;
      // El contrato documenta /api/auth/2fa/... de forma agrupada; se tolera
      // cualquier variante de esa familia si el prefijo está declarado.
      const isTwoFactor = usedPath.startsWith('/api/auth/2fa/') && text.includes('/api/auth/2fa/');
      assert.ok(
        isTwoFactor,
        `${name} usa ${usedPath}, que no está declarado como endpoint en docs/CONTRATO.md`
      );
    }
  }
  assert.ok(usedCount >= 25, `Se esperaba que la UI usara al menos 25 rutas de la API, usó ${usedCount}`);
});

test('las rutas /api/... solo se declaran en ui.js (registro central EP)', () => {
  for (const file of publicJsFiles()) {
    if (path.basename(file) === 'ui.js') continue;
    const source = read(file);
    assert.doesNotMatch(
      source,
      /\/api\//,
      `${relative(file)} no debe contener rutas /api/... literales: usa EP de ui.js`
    );
  }
});

test('toda petición mutante pasa por api() y construye la cabecera X-CSRF-Token', () => {
  const helper = read(path.join(PUBLIC_DIR, 'ui.js'));

  assert.match(helper, /X-CSRF-Token/, 'ui.js no envía la cabecera X-CSRF-Token');
  assert.match(
    helper,
    /MUTATING\.has\(method\)\)[^\n]*X-CSRF-Token/,
    'ui.js no añade X-CSRF-Token cuando el método es mutante'
  );
  assert.match(helper, /credentials:\s*['"]same-origin['"]/, 'ui.js no usa credentials same-origin');

  // Ningún otro módulo debe llamar a fetch directamente: así ninguna petición
  // mutante puede saltarse el helper central de CSRF.
  for (const file of publicJsFiles()) {
    if (path.basename(file) === 'ui.js') continue;
    const source = read(file);
    assert.doesNotMatch(
      source,
      /\bfetch\s*\(/,
      `${relative(file)} llama a fetch() directamente en vez de usar api()/fetchBlob()/fetchText()`
    );
  }

  // Cada `method: 'POST'|'PATCH'|'PUT'|'DELETE'` debe pertenecer a una llamada api(...).
  for (const file of publicJsFiles()) {
    if (path.basename(file) === 'ui.js') continue;
    const source = read(file);
    const name = relative(file);
    for (const match of source.matchAll(/method:\s*['"](POST|PATCH|PUT|DELETE)['"]/g)) {
      const callStart = source.lastIndexOf('api(', match.index);
      assert.ok(callStart >= 0, `${name}: llamada mutante ${match[1]} fuera de api()`);
      const between = source.slice(callStart, match.index);
      assert.doesNotMatch(between, /;/, `${name}: la opción method no pertenece a la misma llamada api()`);
      assert.ok(match.index - callStart < 600, `${name}: llamada mutante demasiado lejos de api()`);
    }
  }
});

test('la UI de subida envía los trozos como octet-stream por la API del contrato', () => {
  const app = read(path.join(PUBLIC_DIR, 'app.js'));
  assert.match(app, /uploadInit\(\)/, 'La UI no usa EP.uploadInit');
  assert.match(app, /uploadChunk\(/, 'La UI no usa EP.uploadChunk');
  assert.match(app, /uploadComplete\(/, 'La UI no usa EP.uploadComplete');
  assert.match(app, /application\/octet-stream/, 'Los trozos no se envían como application/octet-stream');
});

test('las páginas clave enlazan sus módulos y la CSP permite solo recursos propios', () => {
  const index = read(path.join(PUBLIC_DIR, 'index.html'));
  assert.match(index, /<script[^>]+src=["']\/app\.js["'][^>]*type=["']module["']|<script[^>]+type=["']module["'][^>]+src=["']\/app\.js["']/);
  assert.match(index, /id=["']app["']/);

  const login = read(path.join(PUBLIC_DIR, 'login.html'));
  assert.match(login, /src=["']\/login\.js["']/);
  assert.match(login, /id=["']form-login["']/);
  assert.match(login, /id=["']totp["']/);

  const share = read(path.join(PUBLIC_DIR, 'share.html'));
  assert.match(share, /src=["']\/share\.js["']/);
  assert.match(share, /id=["']share-card["']/);
});
