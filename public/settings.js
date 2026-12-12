// Vista de Ajustes: perfil, contraseña, 2FA, sesiones e información del servidor.

import {
  $,
  el,
  icon,
  api,
  EP,
  toast,
  handleError,
  openDialog,
  confirmDialog,
  copyText,
  downloadTextFile,
  formatBytes,
  formatDate,
  formatRelative,
  setButtonBusy,
  ApiError,
  getWallpaper,
  setWallpaper,
  clearWallpaper
} from './ui.js';

let wired = false;

export function initSettings(ctx) {
  if (wired) return;
  wired = true;

  $('#form-password').addEventListener('submit', (event) => {
    event.preventDefault();
    changePassword(ctx);
  });

  $('#btn-2fa-setup').addEventListener('click', () => startTwoFactorSetup(ctx));
  $('#btn-2fa-disable').addEventListener('click', () => disableTwoFactor(ctx));

  const bgFile = $('#bg-file');
  $('#btn-bg-choose').addEventListener('click', () => bgFile.click());
  bgFile.addEventListener('change', () => chooseWallpaperImage(bgFile));
  $('#btn-bg-remove').addEventListener('click', () => {
    clearWallpaper();
    updateWallpaperUI();
    toast('Fondo de pantalla quitado.', 'success');
  });
  updateWallpaperUI();

  const sessionsContainer = $('#sessions-container');
  sessionsContainer.addEventListener('click', async (event) => {
    const revoke = event.target.closest('[data-session-revoke]');
    if (!revoke) return;
    await revokeSession(ctx, revoke.dataset.sessionRevoke, revoke);
  });
}

export async function loadSettings(ctx) {
  const user = ctx.getUser();
  if (!user) return;
  renderProfile(user);
  renderTwoFactorStatus(user);
  renderServerInfo(user);
  await loadSessions(ctx);
}

function infoRow(term, value) {
  return [el('dt', { text: term }), el('dd', { text: value === null || value === undefined ? '—' : String(value) })];
}

function renderProfile(user) {
  const list = $('#profile-info');
  if (!list) return;
  const quota =
    Number(user.quotaBytes) > 0
      ? `${formatBytes(user.usedBytes)} de ${formatBytes(user.quotaBytes)}`
      : `${formatBytes(user.usedBytes)} (sin límite)`;
  list.replaceChildren(
    ...[
      infoRow('Nombre', user.displayName || user.username),
      infoRow('Usuario', user.username),
      infoRow('Correo', user.email || '—'),
      infoRow('Rol', user.isAdmin ? 'Administrador' : 'Usuario'),
      infoRow('Estado', user.status === 'disabled' ? 'Deshabilitado' : 'Activo'),
      infoRow('Verificación en dos pasos', user.totpEnabled ? 'Activada' : 'Desactivada'),
      infoRow('Almacenamiento', quota),
      infoRow('Miembro desde', formatDate(user.createdAt))
    ].flat()
  );
}

function renderTwoFactorStatus(user) {
  const status = $('#twofa-status');
  const setupButton = $('#btn-2fa-setup');
  const disableButton = $('#btn-2fa-disable');
  if (!status) return;
  const enabled = !!user.totpEnabled;
  status.textContent = enabled
    ? 'La verificación en dos pasos está activada. Se pedirá un código al iniciar sesión.'
    : 'La verificación en dos pasos no está activada. Actívala para proteger tu cuenta con un código temporal.';
  if (setupButton) setupButton.hidden = enabled;
  if (disableButton) disableButton.hidden = !enabled;
}

async function renderServerInfo(user) {
  const list = $('#server-info');
  if (!list) return;
  let health = null;
  try {
    health = await api(EP.health());
  } catch {
    health = null;
  }
  const rows = [
    infoRow('Servidor', location.host),
    infoRow('Conexión', location.protocol === 'https:' ? 'HTTPS (cifrada)' : 'HTTP (sin cifrado de transporte)'),
    infoRow('Versión', health && health.version ? String(health.version) : 'No disponible'),
    infoRow('Hora del servidor', health && health.time ? formatDate(health.time) : 'No disponible'),
    infoRow('Cifrado en reposo', 'AES-256-GCM por archivo y por versión'),
    infoRow('Protección de contraseñas', 'scrypt (N=32768, r=8, p=1)'),
    infoRow('Sesión', 'Cookie HttpOnly con protección CSRF')
  ];
  if (user && user.isAdmin) rows.push(infoRow('Panel de administración', 'Disponible'));
  list.replaceChildren(...rows.flat());
}

/* ------------------------------ contraseña ---------------------------- */

async function changePassword(ctx) {
  const current = $('#pw-current');
  const next = $('#pw-new');
  const confirmation = $('#pw-confirm');
  const feedback = $('#pw-feedback');
  feedback.textContent = '';
  feedback.className = 'form-feedback';

  if (!current.value) {
    feedback.textContent = 'Escribe tu contraseña actual.';
    feedback.classList.add('error');
    current.focus();
    return;
  }
  if (next.value.length < 12) {
    feedback.textContent = 'La nueva contraseña debe tener al menos 12 caracteres.';
    feedback.classList.add('error');
    next.focus();
    return;
  }
  if (next.value !== confirmation.value) {
    feedback.textContent = 'La confirmación no coincide con la nueva contraseña.';
    feedback.classList.add('error');
    confirmation.focus();
    return;
  }

  const button = $('#form-password button[type="submit"]');
  setButtonBusy(button, true);
  try {
    await api(EP.password(), { method: 'POST', json: { currentPassword: current.value, newPassword: next.value } });
    feedback.textContent = 'Contraseña actualizada. Las demás sesiones se han cerrado.';
    feedback.classList.add('ok');
    current.value = '';
    next.value = '';
    confirmation.value = '';
    toast('Contraseña actualizada.', 'success');
    await ctx.refreshUser();
    await loadSessions(ctx);
  } catch (err) {
    feedback.textContent = err instanceof ApiError ? err.message : 'No se pudo cambiar la contraseña.';
    feedback.classList.add('error');
    if (!(err instanceof ApiError)) handleError(err, 'No se pudo cambiar la contraseña.');
  } finally {
    setButtonBusy(button, false);
  }
}

/* ------------------------------ sesiones ------------------------------ */

function shortUserAgent(userAgent) {
  const text = String(userAgent || '').trim();
  if (!text) return 'Dispositivo desconocido';
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

async function loadSessions(ctx) {
  const container = $('#sessions-container');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando sesiones…' })
    ])
  );
  try {
    const data = await api(EP.sessions());
    const sessions = data && Array.isArray(data.sessions) ? data.sessions : [];
    container.replaceChildren();
    if (!sessions.length) {
      container.append(el('p', { class: 'muted small', text: 'No hay sesiones activas registradas.' }));
      return;
    }
    const rows = el('tbody');
    for (const session of sessions) {
      const revoke = el('button', {
        class: 'btn btn-danger-ghost btn-sm',
        attrs: { type: 'button', 'data-session-revoke': session.id }
      }, [icon('logout'), el('span', { text: 'Revocar' })]);
      revoke.disabled = !!session.current;
      rows.append(
        el('tr', {}, [
          el('td', {}, [
            el('div', { class: 'cell-name' }, [
              el('span', { class: 'row-icon' }, [icon('user')]),
              el('span', { class: 'break-all', text: shortUserAgent(session.userAgent) })
            ]),
            session.current ? el('span', { class: 'badge badge-success', text: 'Sesión actual' }) : null
          ]),
          el('td', { class: 'cell-meta' }, [session.ip || '—']),
          el('td', { class: 'cell-meta' }, [formatRelative(session.lastSeen)]),
          el('td', { class: 'cell-meta col-date' }, [formatDate(session.createdAt)]),
          el('td', {}, [revoke])
        ])
      );
    }
    const table = el('table', { class: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { attrs: { scope: 'col' }, text: 'Dispositivo' }),
          el('th', { attrs: { scope: 'col' }, text: 'IP' }),
          el('th', { attrs: { scope: 'col' }, text: 'Última actividad' }),
          el('th', { class: 'col-date', attrs: { scope: 'col' }, text: 'Creada' }),
          el('th', { attrs: { scope: 'col' } }, [el('span', { class: 'sr-only', text: 'Acciones' })])
        ])
      ]),
      rows
    ]);
    container.append(el('div', { class: 'table-wrap' }, [table]));
  } catch (err) {
    container.replaceChildren(el('p', { class: 'form-error', text: 'No se pudieron cargar las sesiones.' }));
    handleError(err, 'No se pudieron cargar las sesiones.');
  }
}

async function revokeSession(ctx, id, button) {
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Revocar sesión',
    message: '¿Cerrar esta sesión? El dispositivo tendrá que iniciar sesión de nuevo.',
    confirmLabel: 'Revocar sesión',
    danger: true
  });
  if (!ok) return;
  setButtonBusy(button, true);
  try {
    await api(EP.session(id), { method: 'DELETE' });
    toast('Sesión revocada.', 'success');
    await loadSessions(ctx);
  } catch (err) {
    handleError(err, 'No se pudo revocar la sesión.');
  } finally {
    setButtonBusy(button, false);
  }
}

/* ------------------------------ 2FA ----------------------------------- */

async function startTwoFactorSetup(ctx) {
  const button = $('#btn-2fa-setup');
  setButtonBusy(button, true);
  try {
    const data = await api(EP.setup2fa(), { method: 'POST' });
    showTwoFactorDialog(ctx, data);
  } catch (err) {
    handleError(err, 'No se pudo iniciar la configuración de la verificación en dos pasos.');
  } finally {
    setButtonBusy(button, false);
  }
}

function copyRow(value, label) {
  const code = el('code', { class: 'code-box break-all', text: value });
  const button = el('button', { class: 'btn btn-ghost btn-sm', attrs: { type: 'button', 'aria-label': label } }, [
    icon('copy'),
    el('span', { text: 'Copiar' })
  ]);
  button.addEventListener('click', async () => {
    const ok = await copyText(value);
    toast(ok ? 'Copiado al portapapeles.' : 'No se pudo copiar automáticamente.', ok ? 'success' : 'warn');
  });
  return el('div', { class: 'copy-row' }, [code, button]);
}

function showTwoFactorDialog(ctx, data) {
  const secret = data && data.secret ? String(data.secret) : '';
  const uri = data && data.otpauthUrl ? String(data.otpauthUrl) : '';
  const recoveryCodes = data && Array.isArray(data.recoveryCodes) ? data.recoveryCodes.map(String) : [];

  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const codeInput = el('input', {
    attrs: { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', placeholder: '123456' }
  });

  const codesList = el('ol', { class: 'recovery-codes' });
  for (const code of recoveryCodes) codesList.append(el('li', { text: code }));

  const downloadButton = el('button', { class: 'btn btn-ghost', attrs: { type: 'button' } }, [
    icon('download'),
    el('span', { text: 'Descargar códigos (.txt)' })
  ]);
  downloadButton.addEventListener('click', () => {
    const lines = [
      'Códigos de recuperación — OwnDrive',
      `Usuario: ${(ctx.getUser() && ctx.getUser().username) || ''}`,
      `Generados: ${new Date().toLocaleString('es-ES')}`,
      '',
      ...recoveryCodes
    ];
    downloadTextFile('codigos-recuperacion-nube-privada.txt', lines.join('\r\n'));
  });

  const body = el('div', { class: 'stack' }, [
    el('p', {
      text: 'Escanea o introduce la clave secreta en tu aplicación de autenticación (TOTP). Después introduce el código de 6 dígitos para activar la verificación en dos pasos.'
    }),
    el('div', { class: 'stack' }, [
      el('span', { class: 'muted small', text: 'Clave secreta' }),
      copyRow(secret, 'Copiar clave secreta')
    ]),
    el('div', { class: 'stack' }, [
      el('span', { class: 'muted small', text: 'URI otpauth' }),
      copyRow(uri, 'Copiar URI otpauth')
    ]),
    el('div', { class: 'alert' }, [
      icon('warning'),
      el('p', {
        text: 'Guarda estos códigos de recuperación en un lugar seguro. No volverás a verlos y son la única forma de entrar si pierdes el dispositivo.'
      })
    ]),
    el('div', { class: 'stack' }, [
      el('span', { class: 'muted small', text: 'Códigos de recuperación' }),
      codesList,
      el('div', {}, [downloadButton])
    ]),
    el('label', { class: 'field' }, [
      el('span', { text: 'Código de verificación actual' }),
      codeInput
    ]),
    feedback
  ]);

  let handle = null;
  handle = openDialog({
    title: 'Activar verificación en dos pasos',
    size: 'md',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'enable',
        label: 'Activar 2FA',
        kind: 'primary',
        icon: 'shield',
        onClick: async () => {
          feedback.textContent = '';
          const code = codeInput.value.trim();
          if (!/^\d{6}$/.test(code)) {
            feedback.textContent = 'Escribe el código de 6 dígitos de tu aplicación.';
            codeInput.focus();
            return false;
          }
          try {
            await api(EP.enable2fa(), { method: 'POST', json: { code } });
            toast('Verificación en dos pasos activada.', 'success');
            await ctx.refreshUser();
            await loadSettings(ctx);
            return true;
          } catch (err) {
            if (err instanceof ApiError && (err.status === 400 || err.status === 401)) {
              feedback.textContent = 'El código no es válido o ya caducó. Espera al siguiente código e inténtalo de nuevo.';
              codeInput.select();
              return false;
            }
            handleError(err, 'No se pudo activar la verificación en dos pasos.');
            return false;
          }
        }
      }
    ]
  });
  return handle;
}

function disableTwoFactor(ctx) {
  const password = el('input', { attrs: { type: 'password', autocomplete: 'current-password' } });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const body = el('form', { class: 'form', attrs: { novalidate: 'novalidate' } }, [
    el('p', { text: 'Para desactivar la verificación en dos pasos, confirma tu contraseña actual.' }),
    el('label', { class: 'field' }, [el('span', { text: 'Contraseña actual' }), password]),
    feedback
  ]);
  let handle = null;
  handle = openDialog({
    title: 'Desactivar verificación en dos pasos',
    size: 'sm',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'disable',
        label: 'Desactivar 2FA',
        kind: 'danger',
        onClick: async () => {
          feedback.textContent = '';
          if (!password.value) {
            feedback.textContent = 'Escribe tu contraseña actual.';
            password.focus();
            return false;
          }
          try {
            await api(EP.disable2fa(), { method: 'POST', json: { password: password.value } });
            toast('Verificación en dos pasos desactivada.', 'success');
            await ctx.refreshUser();
            await loadSettings(ctx);
            return true;
          } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
              feedback.textContent = 'La contraseña no es correcta.';
              password.select();
              return false;
            }
            handleError(err, 'No se pudo desactivar la verificación en dos pasos.');
            return false;
          }
        }
      }
    ]
  });
  return handle;
}

/* ------------------------------------------------------------------ */
/* Fondo de pantalla (local a este navegador)                          */
/* ------------------------------------------------------------------ */

function updateWallpaperUI() {
  const preview = $('#bg-preview');
  const removeButton = $('#btn-bg-remove');
  const status = $('#bg-status');
  if (!preview || !removeButton) return;
  const url = getWallpaper();
  if (url) {
    preview.src = url;
    preview.hidden = false;
    removeButton.hidden = false;
    if (status) status.textContent = 'Fondo personalizado activo en este navegador.';
  } else {
    preview.removeAttribute('src');
    preview.hidden = true;
    removeButton.hidden = true;
    if (status) status.textContent = '';
  }
}

async function chooseWallpaperImage(input) {
  const file = input.files && input.files[0] ? input.files[0] : null;
  input.value = '';
  if (!file) return;
  if (!/^image\//i.test(file.type || '')) {
    toast('Elige un archivo de imagen (JPG, PNG, WebP, GIF o AVIF).', 'error');
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    toast('La imagen es demasiado grande (máximo 20 MB).', 'error');
    return;
  }
  try {
    const dataUrl = await prepareWallpaperImage(file);
    setWallpaper(dataUrl);
    updateWallpaperUI();
    toast('Fondo de pantalla actualizado.', 'success');
  } catch (err) {
    handleError(err, 'No se pudo usar esa imagen como fondo.');
  }
}

function prepareWallpaperImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      try {
        const maxWidth = 1920;
        const maxHeight = 1080;
        const naturalWidth = image.naturalWidth || image.width || maxWidth;
        const naturalHeight = image.naturalHeight || image.height || maxHeight;
        const scale = Math.min(1, maxWidth / naturalWidth, maxHeight / naturalHeight);
        const width = Math.max(1, Math.round(naturalWidth * scale));
        const height = Math.max(1, Math.round(naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('No se pudo procesar la imagen.');
        ctx.drawImage(image, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        if (!dataUrl || dataUrl.length < 32) throw new Error('No se pudo procesar la imagen.');
        resolve(dataUrl);
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo leer la imagen seleccionada.'));
    };
    image.src = url;
  });
}