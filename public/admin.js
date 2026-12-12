// Vista de administración: estadísticas, usuarios y auditoría.

import {
  $,
  el,
  icon,
  api,
  EP,
  toast,
  handleError,
  openDialog,
  formatBytes,
  formatDate,
  formatNumber,
  duration,
  setButtonBusy,
  emptyState,
  debounce,
  ApiError
} from './ui.js';

const GB = 1024 * 1024 * 1024;
const adminState = {
  users: [],
  audit: [],
  auditOffset: 0,
  auditLimit: 100,
  auditFilter: ''
};
let wired = false;

export function initAdmin(ctx) {
  if (wired) return;
  wired = true;

  $('#btn-admin-refresh').addEventListener('click', () => loadAdmin(ctx));
  $('#btn-create-user').addEventListener('click', () => openUserDialog(ctx, null));

  const usersContainer = $('#users-container');
  usersContainer.addEventListener('click', (event) => {
    const button = event.target.closest('[data-user-action="edit"]');
    if (!button) return;
    const user = adminState.users.find((candidate) => String(candidate.id) === String(button.dataset.userId));
    if (user) openUserDialog(ctx, user);
  });

  $('#btn-audit-refresh').addEventListener('click', () => loadAudit(ctx, true));
  $('#btn-audit-verify').addEventListener('click', verifyAudit);

  const filterInput = $('#audit-filter');
  filterInput.addEventListener(
    'input',
    debounce(() => {
      adminState.auditFilter = filterInput.value.trim();
      renderAudit();
    }, 250)
  );

  $('#audit-limit').addEventListener('change', (event) => {
    adminState.auditLimit = Number(event.target.value) || 100;
    loadAudit(ctx, true);
  });

  $('#btn-audit-prev').addEventListener('click', () => {
    adminState.auditOffset = Math.max(0, adminState.auditOffset - adminState.auditLimit);
    loadAudit(ctx);
  });
  $('#btn-audit-next').addEventListener('click', () => {
    adminState.auditOffset += adminState.auditLimit;
    loadAudit(ctx);
  });
}

export async function loadAdmin(ctx) {
  const user = ctx.getUser();
  if (!user || !user.isAdmin) return;
  await Promise.all([loadStats(), loadUsers(), loadAudit(ctx, true)]);
}

/* ------------------------------ estadísticas -------------------------- */

async function loadStats() {
  const container = $('#stats-cards');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando estadísticas…' })
    ])
  );
  try {
    const stats = await api(EP.adminStats());
    container.replaceChildren(...statCards(stats || {}));
  } catch (err) {
    handleError(err, 'No se pudieron cargar las estadísticas.');
    container.replaceChildren(
      el('p', { class: 'form-error', text: 'No se pudieron cargar las estadísticas del servidor.' })
    );
  }
}

function statCards(stats) {
  const entries = [
    { icon: 'users', label: 'Usuarios', value: formatNumber(stats.users) },
    { icon: 'file', label: 'Archivos', value: formatNumber(stats.files) },
    { icon: 'folder', label: 'Carpetas', value: formatNumber(stats.folders) },
    { icon: 'hard-drive', label: 'Datos almacenados', value: formatBytes(stats.bytesUsed) },
    { icon: 'link', label: 'Enlaces compartidos', value: formatNumber(stats.shares) },
    { icon: 'hard-drive', label: 'Disco libre', value: formatBytes(stats.diskFree) },
    { icon: 'hard-drive', label: 'Disco total', value: formatBytes(stats.diskTotal) },
    { icon: 'clock', label: 'Tiempo activo', value: duration(stats.uptimeSec) }
  ];
  return entries.map((entry) =>
    el('div', { class: 'stat-card' }, [
      el('span', { class: 'stat-label' }, [icon(entry.icon), el('span', { text: entry.label })]),
      el('span', { class: 'stat-value', text: entry.value })
    ])
  );
}

/* ------------------------------ usuarios ------------------------------ */

async function loadUsers() {
  const container = $('#users-container');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando usuarios…' })
    ])
  );
  try {
    const data = await api(EP.adminUsers());
    adminState.users = data && Array.isArray(data.users) ? data.users : [];
    renderUsers();
  } catch (err) {
    handleError(err, 'No se pudieron cargar los usuarios.');
    container.replaceChildren(el('p', { class: 'form-error', text: 'No se pudieron cargar los usuarios.' }));
  }
}

function quotaLabel(user) {
  const used = formatBytes(user.usedBytes);
  return Number(user.quotaBytes) > 0 ? `${used} / ${formatBytes(user.quotaBytes)}` : `${used} / sin límite`;
}

function renderUsers() {
  const container = $('#users-container');
  if (!container) return;
  container.replaceChildren();
  if (!adminState.users.length) {
    container.append(
      emptyState({
        iconName: 'users',
        title: 'No hay usuarios',
        message: 'Crea el primer usuario con el botón «Crear usuario».'
      })
    );
    return;
  }
  const rows = el('tbody');
  for (const user of adminState.users) {
    const editButton = el('button', {
      class: 'btn btn-ghost btn-sm',
      attrs: { type: 'button', 'data-user-action': 'edit', 'data-user-id': user.id }
    }, [icon('edit'), el('span', { text: 'Editar' })]);
    rows.append(
      el('tr', {}, [
        el('td', {}, [
          el('strong', { text: user.username }),
          el('span', { class: 'muted small', text: user.displayName || '' })
        ]),
        el('td', { class: 'cell-meta' }, [user.email || '—']),
        el('td', {}, [
          user.isAdmin
            ? el('span', { class: 'badge badge-accent', text: 'Admin' })
            : el('span', { class: 'badge badge-soft', text: 'Usuario' })
        ]),
        el('td', {}, [
          user.status === 'disabled'
            ? el('span', { class: 'badge badge-danger', text: 'Deshabilitado' })
            : el('span', { class: 'badge badge-success', text: 'Activo' })
        ]),
        el('td', { class: 'cell-meta num' }, [quotaLabel(user)]),
        el('td', {}, [
          user.totpEnabled
            ? el('span', { class: 'badge badge-success', text: '2FA' })
            : el('span', { class: 'badge badge-soft', text: 'Sin 2FA' })
        ]),
        el('td', { class: 'cell-meta' }, [formatDate(user.createdAt)]),
        el('td', {}, [editButton])
      ])
    );
  }
  const table = el('div', { class: 'table-wrap' }, [
    el('table', { class: 'data-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { attrs: { scope: 'col' }, text: 'Usuario' }),
          el('th', { attrs: { scope: 'col' }, text: 'Correo' }),
          el('th', { attrs: { scope: 'col' }, text: 'Rol' }),
          el('th', { attrs: { scope: 'col' }, text: 'Estado' }),
          el('th', { attrs: { scope: 'col' }, text: 'Cuota' }),
          el('th', { attrs: { scope: 'col' }, text: '2FA' }),
          el('th', { attrs: { scope: 'col' }, text: 'Creado' }),
          el('th', { attrs: { scope: 'col' } }, [el('span', { class: 'sr-only', text: 'Acciones' })])
        ])
      ]),
      rows
    ])
  ]);
  container.append(table);
}

function gbToBytes(value) {
  const gb = Number(value);
  if (!Number.isFinite(gb) || gb <= 0) return 0;
  return Math.round(gb * GB);
}

function bytesToGb(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return String(Math.round((bytes / GB) * 100) / 100);
}

function openUserDialog(ctx, user) {
  const isNew = !user;
  const username = el('input', {
    attrs: { type: 'text', autocomplete: 'username', spellcheck: 'false', maxlength: '32' }
  });
  const password = el('input', { attrs: { type: 'password', autocomplete: 'new-password' } });
  const displayName = el('input', { attrs: { type: 'text', autocomplete: 'name', maxlength: '120' } });
  const email = el('input', { attrs: { type: 'email', autocomplete: 'email', maxlength: '200' } });
  const quota = el('input', { attrs: { type: 'number', min: '0', step: '0.5', placeholder: '0 = sin límite' } });
  const status = el('select', {}, [
    el('option', { attrs: { value: 'active' }, text: 'Activo' }),
    el('option', { attrs: { value: 'disabled' }, text: 'Deshabilitado' })
  ]);
  const isAdmin = el('input', { attrs: { type: 'checkbox' } });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });

  if (!isNew) {
    username.value = user.username || '';
    username.disabled = true;
    displayName.value = user.displayName || '';
    email.value = user.email || '';
    quota.value = bytesToGb(user.quotaBytes);
    status.value = user.status === 'disabled' ? 'disabled' : 'active';
    isAdmin.checked = !!user.isAdmin;
  }

  const body = el('form', { class: 'form', attrs: { novalidate: 'novalidate' } }, [
    el('label', { class: 'field' }, [
      el('span', { text: isNew ? 'Nombre de usuario' : 'Nombre de usuario (no editable)' }),
      username
    ]),
    el('label', { class: 'field' }, [
      el('span', { text: isNew ? 'Contraseña' : 'Nueva contraseña (opcional)' }),
      password
    ]),
    el('label', { class: 'field' }, [el('span', { text: 'Nombre visible' }), displayName]),
    el('label', { class: 'field' }, [el('span', { text: 'Correo electrónico' }), email]),
    el('label', { class: 'field' }, [
      el('span', { text: 'Cuota en GB (0 = sin límite)' }),
      quota
    ]),
    el('label', { class: 'field' }, [el('span', { text: 'Estado' }), status]),
    el('label', { class: 'field-inline' }, [isAdmin, el('span', { text: 'Es administrador' })]),
    feedback
  ]);

  let handle = null;
  handle = openDialog({
    title: isNew ? 'Crear usuario' : `Editar «${user.username}»`,
    size: 'md',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'save',
        label: isNew ? 'Crear usuario' : 'Guardar cambios',
        kind: 'primary',
        onClick: async () => {
          feedback.textContent = '';
          const usernameValue = username.value.trim().toLowerCase();
          const passwordValue = password.value;
          const quotaBytes = gbToBytes(quota.value);
          const displayValue = displayName.value.trim();
          const emailValue = email.value.trim();

          if (isNew) {
            if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(usernameValue)) {
              feedback.textContent = 'Usuario: de 3 a 32 caracteres, minúsculas, números, punto, guion o guion bajo.';
              username.focus();
              return false;
            }
            if (passwordValue.length < 12) {
              feedback.textContent = 'La contraseña debe tener al menos 12 caracteres.';
              password.focus();
              return false;
            }
          } else if (passwordValue && passwordValue.length < 12) {
            feedback.textContent = 'La nueva contraseña debe tener al menos 12 caracteres.';
            password.focus();
            return false;
          }

          try {
            if (isNew) {
              await api(EP.adminUsers(), {
                method: 'POST',
                json: {
                  username: usernameValue,
                  password: passwordValue,
                  displayName: displayValue || undefined,
                  email: emailValue || undefined,
                  isAdmin: isAdmin.checked,
                  quotaBytes
                }
              });
              toast(`Usuario «${usernameValue}» creado.`, 'success');
            } else {
              const payload = {
                displayName: displayValue,
                email: emailValue,
                quotaBytes,
                status: status.value,
                isAdmin: isAdmin.checked
              };
              if (passwordValue) payload.password = passwordValue;
              await api(EP.adminUser(user.id), { method: 'PATCH', json: payload });
              toast('Usuario actualizado.', 'success');
            }
            await Promise.all([loadUsers(), loadStats()]);
            return true;
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              feedback.textContent = 'Ya existe un usuario con ese nombre.';
              username.focus();
              return false;
            }
            if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
              feedback.textContent = err.message;
              return false;
            }
            handleError(err, isNew ? 'No se pudo crear el usuario.' : 'No se pudo actualizar el usuario.');
            return false;
          }
        }
      }
    ]
  });
  return handle;
}

/* ------------------------------ auditoría ------------------------------ */

async function loadAudit(ctx, reset = false) {
  const container = $('#audit-container');
  if (!container) return;
  if (reset) adminState.auditOffset = 0;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando auditoría…' })
    ])
  );
  try {
    const data = await api(EP.adminAudit(adminState.auditLimit, adminState.auditOffset));
    adminState.audit = data && Array.isArray(data.entries) ? data.entries : [];
    renderAudit();
  } catch (err) {
    handleError(err, 'No se pudo cargar la auditoría.');
    container.replaceChildren(el('p', { class: 'form-error', text: 'No se pudo cargar la auditoría.' }));
  }
}

function auditMatches(entry, filter) {
  if (!filter) return true;
  const needle = filter.toLowerCase();
  const haystack = [entry.action, entry.username, entry.target, entry.detail, entry.ip]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function renderAudit() {
  const container = $('#audit-container');
  if (!container) return;
  const entries = adminState.audit.filter((entry) => auditMatches(entry, adminState.auditFilter));
  container.replaceChildren();
  if (!entries.length) {
    container.append(
      el('p', {
        class: 'muted small',
        text: adminState.auditFilter ? 'Ninguna entrada coincide con el filtro.' : 'No hay entradas de auditoría.'
      })
    );
  } else {
    const rows = el('tbody');
    for (const entry of entries) {
      rows.append(
        el('tr', {}, [
          el('td', { class: 'cell-meta num' }, [formatDate(entry.ts)]),
          el('td', { class: 'cell-meta' }, [entry.username || '—']),
          el('td', {}, [el('span', { class: 'badge badge-soft', text: String(entry.action || '—') })]),
          el('td', { class: 'cell-meta break-all' }, [String(entry.target || '—')]),
          el('td', { class: 'cell-meta break-all' }, [entry.detail ? String(entry.detail).slice(0, 160) : '—']),
          el('td', { class: 'cell-meta' }, [entry.ip || '—'])
        ])
      );
    }
    container.append(
      el('div', { class: 'table-wrap' }, [
        el('table', { class: 'data-table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { attrs: { scope: 'col' }, text: 'Fecha' }),
              el('th', { attrs: { scope: 'col' }, text: 'Usuario' }),
              el('th', { attrs: { scope: 'col' }, text: 'Acción' }),
              el('th', { attrs: { scope: 'col' }, text: 'Objetivo' }),
              el('th', { attrs: { scope: 'col' }, text: 'Detalle' }),
              el('th', { attrs: { scope: 'col' }, text: 'IP' })
            ])
          ]),
          rows
        ])
      ])
    );
  }
  const pageInfo = $('#audit-page-info');
  if (pageInfo) {
    if (!adminState.audit.length) pageInfo.textContent = 'Sin entradas';
    else pageInfo.textContent = `Mostrando ${adminState.auditOffset + 1}–${adminState.auditOffset + adminState.audit.length}`;
  }
  const prev = $('#btn-audit-prev');
  const next = $('#btn-audit-next');
  if (prev) prev.disabled = adminState.auditOffset <= 0;
  if (next) next.disabled = adminState.audit.length < adminState.auditLimit;
}

async function verifyAudit() {
  const output = $('#audit-verify-result');
  const button = $('#btn-audit-verify');
  if (output) {
    output.textContent = 'Verificando la cadena de auditoría…';
    output.className = 'form-feedback';
  }
  setButtonBusy(button, true);
  try {
    const data = await api(EP.adminAuditVerify());
    if (!output) return;
    if (data && data.ok) {
      output.textContent = `Cadena de auditoría íntegra: ${formatNumber(data.checked)} entradas verificadas.`;
      output.className = 'form-feedback ok';
    } else {
      const broken = data && data.brokenAt !== null && data.brokenAt !== undefined ? ` (ruptura en la entrada #${data.brokenAt})` : '';
      output.textContent = `Se detectó una posible manipulación de la auditoría${broken}. Revisa la integridad del servidor.`;
      output.className = 'form-feedback error';
    }
  } catch (err) {
    if (output) {
      output.textContent = 'No se pudo verificar la integridad de la auditoría.';
      output.className = 'form-feedback error';
    }
    handleError(err, 'No se pudo verificar la integridad de la auditoría.');
  } finally {
    setButtonBusy(button, false);
  }
}
