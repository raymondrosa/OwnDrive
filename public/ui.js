// Utilidades compartidas del panel web de Nube Privada.
// Vanilla JS, sin dependencias. La CSP del servidor exige script-src 'self' y
// style-src 'self': aquí no se inyecta HTML con estilos inline ni scripts inline.
// Todo lo dinámico se construye con la API del DOM y clases CSS.

const SVG_NS = 'http://www.w3.org/2000/svg';
const THEME_KEY = 'np-theme';
const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

let csrfToken = '';
let redirectOn401 = true;
let iconsInstalled = false;
let toastHost = null;
let dialogSeq = 0;

/* ------------------------------------------------------------------ */
/* Errores y estado global                                             */
/* ------------------------------------------------------------------ */

export class ApiError extends Error {
  constructor(code, message, status = 0, data = null, retryAfterSec = 0) {
    super(message || 'Error de la API');
    this.name = 'ApiError';
    this.code = code || 'INTERNAL';
    this.status = status;
    this.data = data || null;
    this.retryAfterSec = retryAfterSec || 0;
    this.handled = false;
  }
}

function abortError() {
  return new ApiError('ABORTED', 'Operación cancelada', 0);
}

function networkError() {
  return new ApiError(
    'NETWORK',
    'No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.',
    0
  );
}

function statusMessage(status) {
  switch (status) {
    case 400:
      return 'La solicitud no es válida.';
    case 401:
      return 'Tu sesión no es válida o expiró.';
    case 403:
      return 'No tienes permiso para realizar esta acción.';
    case 404:
      return 'No se encontró el recurso solicitado.';
    case 409:
      return 'La operación entra en conflicto con el estado actual.';
    case 413:
      return 'El archivo o la solicitud es demasiado grande.';
    case 429:
      return 'Demasiadas solicitudes. Espera un momento.';
    case 500:
    case 502:
    case 503:
      return 'El servidor tuvo un problema. Inténtalo de nuevo.';
    default:
      return `La operación falló (código ${status}).`;
  }
}

export function setCsrf(token) {
  csrfToken = token || '';
}

export function setAuthRedirect(enabled) {
  redirectOn401 = !!enabled;
}

function goToLogin() {
  if (location.pathname !== '/login') location.replace('/login');
}

async function parseError(res) {
  let payload = null;
  const type = res.headers.get('content-type') || '';
  try {
    if (type.includes('application/json')) payload = await res.json();
    else {
      const text = await res.text();
      if (text) payload = { error: { message: text.slice(0, 300) } };
    }
  } catch {
    payload = null;
  }
  const info = payload && payload.error ? payload.error : payload || {};
  const retryAfter =
    Number(res.headers.get('retry-after')) || Number(info.retryAfterSec) || 0;
  const err = new ApiError(
    info.code || `HTTP_${res.status}`,
    info.message || statusMessage(res.status),
    res.status,
    payload,
    retryAfter
  );
  if (res.status === 401 && redirectOn401) {
    err.handled = true;
    goToLogin();
  } else if (res.status === 403) {
    err.handled = true;
    toast('No tienes permiso para realizar esta acción.', 'warn');
  } else if (res.status === 429) {
    err.handled = true;
    toast(`Demasiadas solicitudes. Inténtalo de nuevo en ${retryAfter || 30} s.`, 'warn');
  }
  return err;
}

/* ------------------------------------------------------------------ */
/* Rutas de la API (única fuente de verdad en el cliente)              */
/* ------------------------------------------------------------------ */

export const EP = {
  health: () => '/api/health',
  me: () => '/api/auth/me',
  login: () => '/api/auth/login',
  logout: () => '/api/auth/logout',
  password: () => '/api/auth/password',
  sessions: () => '/api/auth/sessions',
  session: (id) => `/api/auth/sessions/${id}`,
  setup2fa: () => '/api/auth/2fa/setup',
  enable2fa: () => '/api/auth/2fa/enable',
  disable2fa: () => '/api/auth/2fa/disable',

  files: (folderId) =>
    folderId === null || folderId === undefined || folderId === ''
      ? '/api/files'
      : `/api/files?folderId=${folderId}`,
  file: (id) => `/api/files/${id}`,
  folders: () => '/api/files/folders',
  folder: (id) => `/api/files/folders/${id}`,
  uploadInit: () => '/api/files/upload/init',
  uploadChunk: (uploadId, index) => `/api/files/upload/${uploadId}/chunks/${index}`,
  uploadComplete: (uploadId) => `/api/files/upload/${uploadId}/complete`,
  uploadCancel: (uploadId) => `/api/files/upload/${uploadId}`,
  download: (id) => `/api/files/${id}/download`,
  preview: (id) => `/api/files/${id}/preview`,
  previewPdf: (id) => `/api/files/${id}/preview.pdf`,
  bulkRename: () => '/api/files/bulk-rename',
  versions: (id) => `/api/files/${id}/versions`,
  restoreVersion: (id, version) => `/api/files/${id}/versions/${version}/restore`,
  search: (q) => `/api/search?q=${encodeURIComponent(q)}`,

  trash: () => '/api/trash',
  trashEmpty: () => '/api/trash/empty',
  trashRestore: (kind, id) => `/api/trash/${kind}/${id}/restore`,
  trashItem: (kind, id) => `/api/trash/${kind}/${id}`,

  shares: () => '/api/shares',
  share: (id) => `/api/shares/${id}`,
  publicShare: (token) => `/api/public/shares/${token}`,
  publicUnlock: (token) => `/api/public/shares/${token}/unlock`,
  publicDownload: (token) => `/api/public/shares/${token}/download`,

  adminUsers: () => '/api/admin/users',
  adminUser: (id) => `/api/admin/users/${id}`,
  adminStats: () => '/api/admin/stats',
  adminAudit: (limit, offset) => `/api/admin/audit?limit=${limit}&offset=${offset}`,
  adminAuditVerify: () => '/api/admin/audit/verify'
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

// Toda petición mutante sale de aquí y lleva la cabecera X-CSRF-Token con el
// valor entregado por /api/auth/login o /api/auth/me.
export async function api(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = Object.assign({ Accept: 'application/json' }, options.headers || {});
  if (MUTATING.has(method)) headers['X-CSRF-Token'] = csrfToken;

  const init = { method, credentials: 'same-origin', headers };
  if (options.signal) init.signal = options.signal;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.json);
  } else if (options.body !== undefined) {
    init.body = options.body;
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw abortError();
    throw networkError();
  }

  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return null;
  const type = res.headers.get('content-type') || '';
  if (!type.includes('application/json')) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      signal: options.signal,
      headers: { Accept: options.accept || '*/*' }
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw abortError();
    throw networkError();
  }
  if (!res.ok) throw await parseError(res);
  return res;
}

export async function fetchBlob(path, options = {}) {
  const res = await request(path, options);
  const blob = await res.blob();
  return { blob, type: res.headers.get('content-type') || '' };
}

export async function fetchText(path, options = {}) {
  const res = await request(path, options);
  const text = await res.text();
  return { text, type: res.headers.get('content-type') || '' };
}

// Consulta solo las cabeceras de un recurso (p. ej. para decidir si un PDF se
// puede mostrar en un <iframe> o si el servidor lo bloquea con X-Frame-Options).
// Usa Range para no descargar el contenido completo.
export async function probeFrameHeaders(path) {
  try {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { Range: 'bytes=0-0' }
    });
    if (res.status === 401 && redirectOn401) goToLogin();
    const info = {
      status: res.status,
      xFrameOptions: String(res.headers.get('x-frame-options') || ''),
      contentSecurityPolicy: String(res.headers.get('content-security-policy') || '')
    };
    if (res.body && typeof res.body.cancel === 'function') {
      try {
        await res.body.cancel();
      } catch {
        /* sin cuerpo que cancelar */
      }
    }
    return info;
  } catch {
    return { status: 0, xFrameOptions: '', contentSecurityPolicy: '' };
  }
}

export async function downloadFile(path, filename = 'archivo') {
  const { blob } = await fetchBlob(path);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'archivo';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function downloadTextFile(filename, contents, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function copyText(value) {
  const text = String(value == null ? '' : value);
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* seguimos con el método clásico */
  }
  const area = el('textarea', {
    class: 'clipboard-fallback',
    attrs: { readonly: 'readonly', 'aria-hidden': 'true', tabindex: '-1' }
  });
  area.value = text;
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

/* ------------------------------------------------------------------ */
/* Pequeños helpers del DOM                                            */
/* ------------------------------------------------------------------ */

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

function appendChildren(node, children) {
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(node, child);
    else if (child instanceof Node) node.append(child);
    else node.append(document.createTextNode(String(child)));
  }
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    switch (key) {
      case 'class':
        node.className = String(value);
        break;
      case 'text':
        node.textContent = String(value);
        break;
      case 'dataset':
        for (const [dataKey, dataValue] of Object.entries(value)) {
          if (dataValue !== undefined && dataValue !== null) node.dataset[dataKey] = String(dataValue);
        }
        break;
      case 'attrs':
        for (const [attr, attrValue] of Object.entries(value)) {
          if (attrValue === undefined || attrValue === null || attrValue === false) continue;
          node.setAttribute(attr, attrValue === true ? '' : String(attrValue));
        }
        break;
      case 'on':
        for (const [eventName, handler] of Object.entries(value)) {
          node.addEventListener(eventName, handler);
        }
        break;
      case 'value':
        node.value = value;
        break;
      case 'checked':
        node.checked = !!value;
        break;
      case 'disabled':
        node.disabled = !!value;
        break;
      case 'hidden':
        node.hidden = !!value;
        break;
      case 'selected':
        node.selected = !!value;
        break;
      default:
        node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

export function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = !!busy;
  button.classList.toggle('is-busy', !!busy);
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

export function debounce(fn, wait = 250) {
  let timer = null;
  return function debounced(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), wait);
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Iconos (sprite SVG local, compatible con CSP)                       */
/* ------------------------------------------------------------------ */

const ICON_SYMBOLS = `
<symbol id="i-cloud" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M18.5 9.5h-1.1a6.5 6.5 0 0 0-12.2 2.1A4.7 4.7 0 0 0 6 21h12.5a5.75 5.75 0 0 0 0-11.5Zm0 9.5H6a2.7 2.7 0 0 1-.3-5.4l1.1-.1.3-1.1a4.5 4.5 0 0 1 8.6-1l.4 1.1h1.4a3.75 3.75 0 0 1 0 7.5Z"/></symbol>
<symbol id="i-folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></symbol>
<symbol id="i-folder-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></symbol>
<symbol id="i-share" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></symbol>
<symbol id="i-trash" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></symbol>
<symbol id="i-settings" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></symbol>
<symbol id="i-shield" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></symbol>
<symbol id="i-logout" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></symbol>
<symbol id="i-menu" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></symbol>
<symbol id="i-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></symbol>
<symbol id="i-search" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></symbol>
<symbol id="i-upload" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></symbol>
<symbol id="i-upload-cloud" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/></symbol>
<symbol id="i-download" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></symbol>
<symbol id="i-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></symbol>
<symbol id="i-file" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></symbol>
<symbol id="i-file-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></symbol>
<symbol id="i-file-code" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/><polyline points="10 13 8 15 10 17"/><polyline points="14 13 16 15 14 17"/></symbol>
<symbol id="i-film" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/></symbol>
<symbol id="i-music" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></symbol>
<symbol id="i-archive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></symbol>
<symbol id="i-more" viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/><circle cx="5" cy="12" r="1.7"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></symbol>
<symbol id="i-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></symbol>
<symbol id="i-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></symbol>
<symbol id="i-history" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/><polyline points="12 7 12 12 15 15"/></symbol>
<symbol id="i-move" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></symbol>
<symbol id="i-warning" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></symbol>
<symbol id="i-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></symbol>
<symbol id="i-users" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></symbol>
<symbol id="i-hard-drive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="12" x2="2" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" y1="16" x2="6.01" y2="16"/><line x1="10" y1="16" x2="10.01" y2="16"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></symbol>
<symbol id="i-chevron-right" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></symbol>
<symbol id="i-chevron-left" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></symbol>
<symbol id="i-arrow-up" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></symbol>
<symbol id="i-arrow-down" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></symbol>
<symbol id="i-list" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></symbol>
<symbol id="i-grid" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></symbol>
<symbol id="i-link" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></symbol>
<symbol id="i-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></symbol>
<symbol id="i-restore" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></symbol>
<symbol id="i-external" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></symbol>
<symbol id="i-check-circle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></symbol>
<symbol id="i-user" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></symbol>
<symbol id="i-mail" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></symbol>
<symbol id="i-edit" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></symbol>
<symbol id="i-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></symbol>
<symbol id="i-alert-circle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></symbol>
<symbol id="i-folder-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="2" y1="11" x2="22" y2="11"/></symbol>
`;

export function installIcons() {
  if (iconsInstalled || document.getElementById('np-icons')) {
    iconsInstalled = true;
    return;
  }
  const sprite = document.createElementNS(SVG_NS, 'svg');
  sprite.setAttribute('id', 'np-icons');
  sprite.setAttribute('class', 'icon-sprite');
  sprite.setAttribute('aria-hidden', 'true');
  sprite.setAttribute('focusable', 'false');
  sprite.innerHTML = ICON_SYMBOLS;
  document.body.prepend(sprite);
  iconsInstalled = true;
}

export function icon(name, className = '') {
  installIcons();
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className ? `ico ${className}` : 'ico');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function fillIcons(root = document) {
  installIcons();
  for (const node of root.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon');
    node.removeAttribute('data-icon');
    node.replaceChildren(icon(name));
  }
}

/* ------------------------------------------------------------------ */
/* Toasts                                                              */
/* ------------------------------------------------------------------ */

const TOAST_ICONS = { info: 'info', success: 'check-circle', warn: 'warning', error: 'alert-circle' };

function ensureToastHost() {
  if (toastHost && document.body.contains(toastHost)) return toastHost;
  toastHost = document.getElementById('np-toasts');
  if (!toastHost) {
    toastHost = el('div', {
      class: 'toasts',
      attrs: { id: 'np-toasts', 'aria-live': 'polite', 'aria-atomic': 'false' }
    });
    document.body.append(toastHost);
  }
  return toastHost;
}

export function toast(message, kind = 'info', timeout = 5200) {
  const text = String(message == null ? '' : message).trim();
  if (!text) return;
  const host = ensureToastHost();
  const closeBtn = el(
    'button',
    { class: 'toast-close', attrs: { type: 'button', 'aria-label': 'Cerrar aviso' } },
    [icon('close')]
  );
  const item = el('div', {
    class: `toast toast-${kind}`,
    attrs: { role: kind === 'error' ? 'alert' : 'status' }
  }, [el('span', { class: 'toast-icon' }, [icon(TOAST_ICONS[kind] || 'info')]), el('p', { text }), closeBtn]);
  let timer = null;
  const dismiss = () => {
    if (timer) clearTimeout(timer);
    item.classList.remove('toast-visible');
    setTimeout(() => item.remove(), 220);
  };
  closeBtn.addEventListener('click', dismiss);
  host.append(item);
  requestAnimationFrame(() => item.classList.add('toast-visible'));
  timer = setTimeout(dismiss, timeout);
}

export function handleError(err, fallback = 'Ocurrió un error inesperado.') {
  if (!err) return;
  if (err instanceof ApiError) {
    if (err.handled || err.code === 'ABORTED' || err.status === 401) return;
    toast(err.message || fallback, err.status === 429 ? 'warn' : 'error');
    return;
  }
  if (err.name === 'AbortError') return;
  console.error(err);
  toast(fallback, 'error');
}

/* ------------------------------------------------------------------ */
/* Diálogos nativos                                                    */
/* ------------------------------------------------------------------ */

function appendBody(container, body) {
  if (body === null || body === undefined) return;
  if (body instanceof Node) {
    container.append(body);
    return;
  }
  if (Array.isArray(body)) {
    for (const item of body) appendBody(container, item);
    return;
  }
  container.append(el('p', { text: String(body) }));
}

function buttonKindClass(action) {
  switch (action.kind) {
    case 'danger':
      return 'btn-danger';
    case 'ghost':
      return 'btn-ghost';
    case 'soft':
      return 'btn-soft';
    default:
      return 'btn-primary';
  }
}

export function openDialog(options = {}) {
  installIcons();
  const title = options.title || '';
  const size = options.size === 'lg' ? 'lg' : options.size === 'sm' ? 'sm' : 'md';
  const uid = `dlg-${++dialogSeq}`;
  const titleId = `${uid}-title`;
  const dialog = el('dialog', {
    class: `dialog dialog-${size}`,
    attrs: { 'aria-labelledby': titleId, 'aria-modal': 'true' }
  });
  const heading = el('h2', { class: 'dialog-title', text: title, attrs: { id: titleId } });
  const closeButton = el(
    'button',
    { class: 'icon-btn dialog-close', attrs: { type: 'button', 'aria-label': 'Cerrar diálogo' } },
    [icon('close')]
  );
  const header = el('div', { class: 'dialog-header' }, [heading, closeButton]);
  const body = el('div', { class: 'dialog-body' });
  appendBody(body, options.body);
  const footer = el('div', { class: 'dialog-actions' });
  dialog.append(header, body, footer);

  let finished = false;
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function finish(value = null) {
    if (finished) return;
    finished = true;
    try {
      dialog.close();
    } catch {
      dialog.remove();
    }
    resolveClosed(value);
    setTimeout(() => dialog.remove(), 0);
  }

  dialog.addEventListener('close', () => {
    if (!finished) {
      finished = true;
      resolveClosed(null);
    }
    dialog.remove();
  });

  const buttons = new Map();
  const handle = {
    dialog,
    body,
    footer,
    buttons,
    closed,
    close: finish
  };

  for (const action of options.actions || []) {
    const label = action.label || 'Aceptar';
    const button = el('button', {
      class: `btn ${buttonKindClass(action)}`,
      attrs: { type: 'button', 'aria-label': action.ariaLabel || label }
    });
    if (action.icon) button.append(icon(action.icon));
    button.append(el('span', { text: label }));
    let running = false;
    button.addEventListener('click', async () => {
      if (running) return;
      running = true;
      setButtonBusy(button, true);
      try {
        const outcome = typeof action.onClick === 'function' ? await action.onClick(handle) : undefined;
        if (outcome !== false) {
          finish({
            action: action.id || label,
            data: outcome === true ? true : outcome === undefined ? null : outcome
          });
        }
      } catch (err) {
        handleError(err, 'La acción no se pudo completar.');
      } finally {
        running = false;
        if (dialog.isConnected) setButtonBusy(button, false);
      }
    });
    buttons.set(action.id || label, button);
    footer.append(button);
  }

  if (!footer.childElementCount) footer.remove();

  closeButton.addEventListener('click', () => finish(null));
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) finish(null);
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    const target = event.target;
    if (!target || target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON' || target.tagName === 'A') return;
    const primary = footer.querySelector('.btn-primary, .btn-danger');
    if (primary) {
      event.preventDefault();
      primary.click();
    }
  });
  const form = body.querySelector('form');
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const primary = footer.querySelector('.btn-primary, .btn-danger');
      if (primary) primary.click();
    });
  }

  document.body.append(dialog);
  dialog.showModal();
  requestAnimationFrame(() => {
    const target =
      body.querySelector('input:not([type="hidden"]), select, textarea') ||
      footer.querySelector('.btn-primary, .btn-danger') ||
      footer.querySelector('.btn');
    if (target) target.focus();
  });

  return handle;
}

export async function confirmDialog(options = {}) {
  const {
    title = 'Confirmar',
    message = '',
    detail = null,
    confirmLabel = 'Confirmar',
    cancelLabel = 'Cancelar',
    danger = false,
    requireText = null
  } = options;
  const body = el('div', { class: 'stack' });
  if (message) body.append(el('p', { text: message }));
  if (detail) body.append(detail instanceof Node ? detail : el('p', { class: 'muted', text: String(detail) }));
  let input = null;
  if (requireText) {
    input = el('input', { attrs: { type: 'text', autocomplete: 'off', spellcheck: 'false' } });
    body.append(
      el('label', { class: 'field' }, [
        el('span', { text: `Escribe «${requireText}» para confirmar` }),
        input
      ])
    );
  }
  const handle = openDialog({
    title,
    body,
    size: 'sm',
    actions: [
      { id: 'cancel', label: cancelLabel, kind: 'ghost' },
      {
        id: 'confirm',
        label: confirmLabel,
        kind: danger ? 'danger' : 'primary',
        onClick: () => {
          if (requireText && (!input || input.value.trim().toUpperCase() !== requireText.toUpperCase())) {
            return false;
          }
          return true;
        }
      }
    ]
  });
  if (input) {
    const confirmButton = handle.buttons.get('confirm');
    const sync = () => {
      confirmButton.disabled = input.value.trim().toUpperCase() !== requireText.toUpperCase();
    };
    input.addEventListener('input', sync);
    sync();
    requestAnimationFrame(() => input.focus());
  }
  const result = await handle.closed;
  return !!result && result.action === 'confirm';
}

/* ------------------------------------------------------------------ */
/* Formato                                                             */
/* ------------------------------------------------------------------ */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const numberFormat = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
const integerFormat = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 });
let dateTimeFormat = null;
try {
  dateTimeFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
} catch {
  dateTimeFormat = new Intl.DateTimeFormat('es-ES');
}

export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return integerFormat.format(n);
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: digits }).format(value)} ${BYTE_UNITS[unit]}`;
}

export function formatSpeed(bytesPerSecond) {
  const n = Number(bytesPerSecond);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${formatBytes(n)}/s`;
}

function toMillis(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatDate(value) {
  const ms = toMillis(value);
  if (!ms) return '—';
  try {
    return dateTimeFormat.format(new Date(ms));
  } catch {
    return '—';
  }
}

export function formatRelative(value) {
  const ms = toMillis(value);
  if (!ms) return '—';
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat('es-ES', { numeric: 'auto' });
  if (abs < 60000) return rtf.format(-Math.round(diff / 1000), 'second');
  if (abs < 3600000) return rtf.format(-Math.round(diff / 60000), 'minute');
  if (abs < 86400000) return rtf.format(-Math.round(diff / 3600000), 'hour');
  if (abs < 604800000) return rtf.format(-Math.round(diff / 86400000), 'day');
  return formatDate(ms);
}

export function duration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  return `${minutes} min`;
}

export function initials(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '?';
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return text.slice(0, 2).toUpperCase();
}

/* ------------------------------------------------------------------ */
/* Tipos de archivo                                                    */
/* ------------------------------------------------------------------ */

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico', 'svg']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac']);
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'xml', 'yml', 'yaml', 'ini', 'cfg', 'conf'
]);
const CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'html', 'htm', 'css', 'scss', 'sh', 'ps1', 'bat', 'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'php', 'sql'
]);
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);
const OFFICE_DOC_EXT = new Set(['doc', 'docx', 'docm', 'dot', 'dotx', 'rtf', 'odt']);
const OFFICE_SHEET_EXT = new Set(['xls', 'xlsx', 'xlsm', 'xlsb', 'ods']);
const OFFICE_SLIDES_EXT = new Set(['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'odp']);
const OFFICE_EXT = new Set([...OFFICE_DOC_EXT, ...OFFICE_SHEET_EXT, ...OFFICE_SLIDES_EXT]);

export function extensionOf(name) {
  const text = String(name || '');
  const dot = text.lastIndexOf('.');
  if (dot <= 0 || dot === text.length - 1) return '';
  return text.slice(dot + 1).toLowerCase();
}

export function isImageFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  return m.startsWith('image/') || IMAGE_EXT.has(extensionOf(name));
}

export function isPdfFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  return m === 'application/pdf' || extensionOf(name) === 'pdf';
}

export function isVideoFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  return m.startsWith('video/') || VIDEO_EXT.has(extensionOf(name));
}

export function isAudioFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  return m.startsWith('audio/') || AUDIO_EXT.has(extensionOf(name));
}

export function isTextFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  const ext = extensionOf(name);
  return (
    m.startsWith('text/') ||
    m.includes('json') ||
    m.includes('xml') ||
    m.includes('javascript') ||
    TEXT_EXT.has(ext) ||
    CODE_EXT.has(ext)
  );
}

export function isOfficeFile(name, mime) {
  const m = String(mime || '').toLowerCase();
  if (
    m.includes('msword') ||
    m.includes('ms-excel') ||
    m.includes('ms-powerpoint') ||
    m.includes('officedocument') ||
    m.includes('opendocument')
  ) {
    return true;
  }
  return OFFICE_EXT.has(extensionOf(name));
}

export function fileVisual(name, mime) {
  const ext = extensionOf(name);
  const m = String(mime || '').toLowerCase();
  if (isImageFile(name, mime)) return { icon: 'image', kind: 'image' };
  if (isPdfFile(name, mime)) return { icon: 'file-text', kind: 'pdf' };
  if (OFFICE_EXT.has(ext)) {
    if (OFFICE_SHEET_EXT.has(ext)) return { icon: 'file-text', kind: 'sheet' };
    if (OFFICE_SLIDES_EXT.has(ext)) return { icon: 'file-text', kind: 'slides' };
    return { icon: 'file-text', kind: 'doc' };
  }
  if (isVideoFile(name, mime)) return { icon: 'film', kind: 'video' };
  if (isAudioFile(name, mime)) return { icon: 'music', kind: 'audio' };
  if (ARCHIVE_EXT.has(ext)) return { icon: 'archive', kind: 'archive' };
  if (CODE_EXT.has(ext)) return { icon: 'file-code', kind: 'code' };
  if (TEXT_EXT.has(ext) || m.startsWith('text/')) return { icon: 'file-text', kind: 'text' };
  if (m.startsWith('image/')) return { icon: 'image', kind: 'image' };
  return { icon: 'file', kind: 'file' };
}

/* ------------------------------------------------------------------ */
/* Estado vacío y tema                                                 */
/* ------------------------------------------------------------------ */

export function emptyState(options = {}) {
  const { iconName = 'folder-open', title = '', message = '', actions = [] } = options;
  const wrapper = el('div', { class: 'empty-state' }, [
    el('span', { class: 'empty-icon' }, [icon(iconName)]),
    el('h3', { text: title })
  ]);
  if (message) wrapper.append(el('p', { class: 'muted', text: message }));
  if (actions.length) {
    const row = el('div', { class: 'btn-row' });
    for (const action of actions) {
      const button = el('button', {
        class: `btn ${action.kind ? `btn-${action.kind}` : 'btn-ghost'}`,
        attrs: { type: 'button' }
      });
      if (action.icon) button.append(icon(action.icon));
      button.append(el('span', { text: action.label }));
      button.addEventListener('click', action.onClick);
      row.append(button);
    }
    wrapper.append(row);
  }
  return wrapper;
}

export function readStore(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStore(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* almacenamiento no disponible */
  }
}

export function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  writeStore(THEME_KEY, next);
  return next;
}

export function initTheme() {
  const stored = readStore(THEME_KEY);
  return applyTheme(stored === 'light' ? 'light' : 'dark');
}

export function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function toggleTheme() {
  return applyTheme(currentTheme() === 'light' ? 'dark' : 'light');
}

/* ------------------------------------------------------------------ */
/* Fondo de pantalla personalizado (solo este navegador)               */
/* ------------------------------------------------------------------ */

const WALLPAPER_KEY = 'np-wallpaper';

export function getWallpaper() {
  const value = readStore(WALLPAPER_KEY);
  return typeof value === 'string' ? value : '';
}

export function applyWallpaper() {
  const body = document.body;
  if (!body) return '';
  const url = getWallpaper();
  if (!url) {
    body.classList.remove('np-custom-bg');
    for (const prop of ['background-image', 'background-size', 'background-position', 'background-attachment', 'background-repeat']) {
      body.style.removeProperty(prop);
    }
    return '';
  }
  body.classList.add('np-custom-bg');
  body.style.backgroundImage =
    'linear-gradient(rgba(4, 8, 15, 0.45), rgba(4, 8, 15, 0.62)), url("' + url + '")';
  body.style.backgroundSize = 'cover';
  body.style.backgroundPosition = 'center';
  body.style.backgroundAttachment = 'fixed';
  body.style.backgroundRepeat = 'no-repeat';
  return url;
}

export function setWallpaper(dataUrl) {
  try {
    window.localStorage.setItem(WALLPAPER_KEY, String(dataUrl || ''));
  } catch {
    throw new Error('No hay espacio en este navegador para guardar la imagen.');
  }
  applyWallpaper();
}

export function clearWallpaper() {
  try {
    window.localStorage.removeItem(WALLPAPER_KEY);
  } catch {
    /* almacenamiento no disponible */
  }
  applyWallpaper();
}
