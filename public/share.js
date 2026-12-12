// Página pública de enlaces compartidos (se sirve en /s/:token).
// No requiere sesión: consulta el enlace público a través de EP (ui.js) y
// gestiona el desbloqueo con contraseña y la descarga.

import {
  $,
  api,
  EP,
  fetchBlob,
  fillIcons,
  formatBytes,
  formatDate,
  icon,
  initTheme,
  setAuthRedirect,
  setButtonBusy
} from './ui.js';

setAuthRedirect(false);
initTheme();
fillIcons(document);

const loading = $('#share-loading');
const errorBox = $('#share-error');
const errorText = $('#share-error-text');
const content = $('#share-content');
const iconBox = $('#share-icon');
const nameEl = $('#share-name');
const detailEl = $('#share-detail');
const passwordBlock = $('#share-password-block');
const passwordInput = $('#share-password');
const unlockButton = $('#share-unlock');
const downloadBlock = $('#share-download-block');
const downloadButton = $('#share-download');
const limitEl = $('#share-limit');
const unavailable = $('#share-unavailable');

let token = '';
let info = null;
let unlocked = false;
let busy = false;

function showError(message) {
  errorText.textContent = message;
  errorBox.hidden = false;
  loading.hidden = true;
}

function clearError() {
  errorText.textContent = '';
  errorBox.hidden = true;
}

function readToken() {
  const match = /^\/s\/(.+?)\/?$/.exec(window.location.pathname);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function fillIcon(container, name) {
  container.replaceChildren(icon(name));
}

function render() {
  loading.hidden = true;
  clearError();
  content.hidden = false;
  nameEl.textContent = info.name || 'Archivo compartido';

  const parts = [];
  if (Number.isFinite(Number(info.size))) parts.push(formatBytes(info.size));
  if (info.mime) parts.push(String(info.mime));
  if (info.expiresAt) parts.push(`Caduca el ${formatDate(info.expiresAt)}`);
  detailEl.textContent = parts.join(' · ');

  fillIcon(iconBox, 'file');
  if (String(info.mime || '').startsWith('image/')) fillIcon(iconBox, 'image');
  else if (String(info.mime || '') === 'application/pdf') fillIcon(iconBox, 'file-text');
  else if (String(info.mime || '').startsWith('video/')) fillIcon(iconBox, 'film');
  else if (String(info.mime || '').startsWith('audio/')) fillIcon(iconBox, 'music');

  const needsPassword = !!info.requiresPassword && !unlocked;
  passwordBlock.hidden = !needsPassword;
  const allowDownload = info.allowDownload !== false;
  downloadBlock.hidden = needsPassword || !allowDownload;
  unavailable.hidden = needsPassword || allowDownload;
  if (!needsPassword && allowDownload) {
    if (info.maxDownloads) {
      limitEl.textContent = `Este enlace tiene un límite de ${info.maxDownloads} descargas.`;
    } else {
      limitEl.textContent = '';
    }
  }
  if (needsPassword) {
    requestAnimationFrame(() => passwordInput.focus());
  }
}

function errorMessage(err) {
  const code = err && err.code ? err.code : '';
  if (code === 'NOT_FOUND' || (err && err.status === 404)) {
    return 'El enlace no existe o ya no está disponible.';
  }
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || (err && err.status === 401) || (err && err.status === 403)) {
    return 'La contraseña no es correcta o el enlace está protegido.';
  }
  if (code === 'LOCKED') {
    return 'El enlace está bloqueado temporalmente por demasiados intentos.';
  }
  if (err && err.status === 429) {
    return `Demasiadas solicitudes. Espera ${err.retryAfterSec || 30} segundos.`;
  }
  if (err && err.code === 'NETWORK') {
    return 'No se pudo conectar con el servidor. Revisa tu conexión.';
  }
  return (err && err.message) || 'No se pudo preparar la descarga del enlace.';
}

function setBusy(value) {
  busy = value;
  setButtonBusy(unlockButton, value);
  setButtonBusy(downloadButton, value);
}

async function loadInfo() {
  if (!token) {
    showError('Este enlace no es válido.');
    return;
  }
  try {
    info = await api(EP.publicShare(token));
    render();
  } catch (err) {
    showError(errorMessage(err));
  }
}

async function unlock() {
  if (busy) return;
  clearError();
  const password = passwordInput.value;
  if (!password) {
    showError('Escribe la contraseña del enlace.');
    passwordInput.focus();
    return;
  }
  setBusy(true);
  try {
    await api(EP.publicUnlock(token), { method: 'POST', json: { password } });
    unlocked = true;
    render();
  } catch (err) {
    showError(errorMessage(err));
  } finally {
    setBusy(false);
  }
}

async function download() {
  if (busy) return;
  clearError();
  setBusy(true);
  try {
    const { blob } = await fetchBlob(EP.publicDownload(token));
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = (info && info.name) || 'archivo';
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (info && info.maxDownloads) limitEl.textContent = 'Descarga iniciada.';
  } catch (err) {
    showError(errorMessage(err));
    if (err && (err.status === 401 || err.status === 403)) {
      unlocked = false;
      if (info && info.requiresPassword) render();
    }
  } finally {
    setBusy(false);
  }
}

token = readToken();
unlockButton.addEventListener('click', unlock);
downloadButton.addEventListener('click', download);
passwordInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    unlock();
  }
});
passwordInput.addEventListener('input', () => {
  if (!errorBox.hidden) clearError();
});

loadInfo();
