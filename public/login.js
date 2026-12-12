// Inicio de sesión del panel web de Nube Privada.
// La página se sirve en /login; la CSP prohíbe scripts inline, así que toda la
// lógica vive aquí.

import {
  $,
  api,
  EP,
  fillIcons,
  initTheme,
  setAuthRedirect,
  setButtonBusy
} from './ui.js';

// Un 401 en el login significa credenciales incorrectas: no debe redirigir.
setAuthRedirect(false);

initTheme();
fillIcons(document);

const form = $('#form-login');
const usernameInput = $('#username');
const passwordInput = $('#password');
const submitButton = $('#login-submit');
const twofaBlock = $('#twofa-block');
const totpInput = $('#totp');
const totpHint = $('#twofa-hint');
const totpLabel = $('#totp-label');
const toggleRecovery = $('#toggle-recovery');
const errorBox = $('#auth-error');
const errorText = $('#auth-error-text');

let recoveryMode = false;
let needsTwoFactor = false;
let busy = false;

function showError(message) {
  errorText.textContent = message;
  errorBox.hidden = false;
}

function clearError() {
  errorText.textContent = '';
  errorBox.hidden = true;
}

function setBusy(value) {
  busy = value;
  setButtonBusy(submitButton, value);
}

function showTwoFactor(hint) {
  needsTwoFactor = true;
  twofaBlock.hidden = false;
  totpInput.required = true;
  if (hint) showError(hint);
  totpInput.focus();
}

function applyRecoveryMode(enabled) {
  recoveryMode = enabled;
  if (enabled) {
    totpLabel.textContent = 'Código de recuperación';
    totpInput.setAttribute('inputmode', 'text');
    totpInput.setAttribute('maxlength', '32');
    totpInput.value = '';
    totpHint.textContent = 'Introduce uno de los códigos de recuperación que guardaste al activar la verificación en dos pasos.';
    toggleRecovery.textContent = 'Usar código de la aplicación';
  } else {
    totpLabel.textContent = 'Código de verificación';
    totpInput.setAttribute('inputmode', 'numeric');
    totpInput.setAttribute('maxlength', '32');
    totpInput.value = '';
    totpHint.textContent = 'Abre tu aplicación de autenticación e introduce el código de 6 dígitos.';
    toggleRecovery.textContent = 'Usar un código de recuperación';
  }
  totpInput.focus();
}

function describeError(err) {
  const code = err && err.code ? err.code : '';
  if (code === 'LOCKED') {
    return 'La cuenta está bloqueada temporalmente por demasiados intentos. Inténtalo más tarde.';
  }
  if (code === 'RATE_LIMITED' || (err && err.status === 429)) {
    const seconds = err && err.retryAfterSec ? err.retryAfterSec : 30;
    return `Demasiados intentos. Espera ${seconds} segundos antes de volver a intentarlo.`;
  }
  if (code === 'FORBIDDEN' || (err && err.status === 403)) {
    return 'Tu cuenta no tiene permiso para iniciar sesión. Contacta con el administrador.';
  }
  if (code === 'UNAUTHORIZED' || (err && err.status === 401)) {
    if (needsTwoFactor) return 'El código de verificación no es válido o ya caducó. Inténtalo de nuevo.';
    return 'Usuario o contraseña incorrectos.';
  }
  if (err && err.code === 'NETWORK') {
    return 'No se pudo conectar con el servidor. Revisa la conexión e inténtalo de nuevo.';
  }
  return (err && err.message) || 'No se pudo iniciar sesión.';
}

async function submitLogin(event) {
  if (event) event.preventDefault();
  if (busy) return;
  clearError();

  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username) {
    showError('Escribe tu nombre de usuario.');
    usernameInput.focus();
    return;
  }
  if (!password) {
    showError('Escribe tu contraseña.');
    passwordInput.focus();
    return;
  }

  const payload = { username, password };
  if (needsTwoFactor) {
    const code = totpInput.value.trim();
    if (!code) {
      showError(recoveryMode ? 'Escribe un código de recuperación.' : 'Escribe el código de verificación.');
      totpInput.focus();
      return;
    }
    payload.totpCode = code;
  }

  setBusy(true);
  try {
    await api(EP.login(), { method: 'POST', json: payload });
    window.location.replace('/');
  } catch (err) {
    if (err && err.code === '2FA_REQUIRED') {
      const message = needsTwoFactor
        ? 'El código no es válido o caducó. Inténtalo de nuevo.'
        : 'Tu cuenta tiene verificación en dos pasos. Introduce el código de tu aplicación o un código de recuperación.';
      showTwoFactor(message);
    } else {
      showError(describeError(err));
    }
  } finally {
    setBusy(false);
  }
}

form.addEventListener('submit', submitLogin);
toggleRecovery.addEventListener('click', () => applyRecoveryMode(!recoveryMode));

for (const input of [usernameInput, passwordInput, totpInput]) {
  input.addEventListener('input', () => {
    if (!errorBox.hidden) clearError();
  });
}

// Si ya hay una sesión válida, esta página no aporta nada: vamos al panel.
(async function redirectIfSignedIn() {
  try {
    await api(EP.me());
    window.location.replace('/');
  } catch {
    /* sin sesión: mostramos el formulario */
  }
})();
