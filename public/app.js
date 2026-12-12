// Aplicación de una sola página del panel web de OwnDrive.
// Rutas por hash: #/files/<id>, #/shared, #/trash, #/settings, #/admin, #/search/<q>.
// La CSP del servidor prohíbe scripts y estilos inline: todo se crea con DOM.

import {
  $,
  $$,
  el,
  icon,
  fillIcons,
  api,
  EP,
  setCsrf,
  fetchText,
  probeFrameHeaders,
  downloadFile,
  toast,
  handleError,
  openDialog,
  confirmDialog,
  copyText,
  formatBytes,
  formatDate,
  formatRelative,
  formatSpeed,
  initials,
  fileVisual,
  isImageFile,
  isPdfFile,
  isVideoFile,
  isAudioFile,
  isTextFile,
  isOfficeFile,
  extensionOf,
  emptyState,
  readStore,
  writeStore,
  initTheme,
  applyWallpaper,
  toggleTheme,
  currentTheme,
  setButtonBusy,
  sleep,
  ApiError
} from './ui.js';
import { initSettings, loadSettings } from './settings.js';
import { initAdmin, loadAdmin } from './admin.js';

const VIEW_KEY = 'np-view';
const SORT_KEY = 'np-sort';
const SORT_DIR_KEY = 'np-sort-dir';
const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });
const ACTIVE_UPLOAD_STATES = new Set(['queued', 'initializing', 'uploading', 'completing']);

const state = {
  user: null,
  csrf: '',
  view: readStore(VIEW_KEY) === 'grid' ? 'grid' : 'list',
  sort: ['name', 'date', 'size'].includes(readStore(SORT_KEY)) ? readStore(SORT_KEY) : 'name',
  sortDir: readStore(SORT_DIR_KEY) === 'desc' ? 'desc' : 'asc',
  files: { folderId: null, folder: null, breadcrumb: [], items: [] },
  searchQuery: '',
  selection: new Set(),
  shareRows: [],
  trash: [],
  uploads: [],
  uploadSeq: 0,
  uploadsRunning: false,
  uploadsHidden: false,
  folderToken: 0,
  menu: null,
  dragDepth: 0
};

let uploadsRenderTimer = null;
let folderRefreshTimer = null;

const refreshCtx = {
  getUser: () => state.user,
  setUser: (user) => {
    state.user = user;
    applyUser();
  },
  refreshUser: () => refreshMeQuiet(),
  refreshActiveView: () => refreshActiveView(),
  navigate: (hash) => {
    if (location.hash === hash) route();
    else location.hash = hash;
  }
};

/* ==================================================================== */
/* Arranque                                                             */
/* ==================================================================== */

initTheme();
applyWallpaper();
fillIcons(document);
updateThemeButton();

(async function boot() {
  try {
    const data = await api(EP.me());
    state.user = data && data.user ? data.user : null;
    state.csrf = (data && data.csrf) || '';
    if (!state.user) throw new ApiError('INTERNAL', 'Respuesta de sesión no válida', 500);
    setCsrf(state.csrf);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      // El helper ya redirigió a /login.
      return;
    }
    showBootError(
      err && err.code === 'NETWORK'
        ? 'No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.'
        : 'No se pudo cargar la sesión. Inténtalo de nuevo en unos segundos.'
    );
    return;
  }

  hideBoot();
  applyUser();
  wireShell();
  initSettings(refreshCtx);
  initAdmin(refreshCtx);

  if (!location.hash || location.hash === '#' || location.hash === '#/') {
    history.replaceState(null, '', '#/files');
  }
  window.addEventListener('hashchange', () => route());
  await route();
})();

function showBootError(message) {
  const boot = $('#boot');
  if (!boot) return;
  boot.replaceChildren(
    emptyState({
      iconName: 'alert-circle',
      title: 'No se pudo cargar la nube',
      message,
      actions: [{ label: 'Recargar página', kind: 'primary', icon: 'refresh', onClick: () => location.reload() }]
    })
  );
}

function hideBoot() {
  const boot = $('#boot');
  if (boot) boot.hidden = true;
  const app = $('#app');
  if (app) app.hidden = false;
}

function applyUser() {
  const user = state.user;
  if (!user) return;
  const display = user.displayName || user.username || 'Usuario';
  $('#user-display').textContent = display;
  $('#user-username').textContent = user.username ? `@${user.username}` : '';
  $('#avatar').textContent = initials(display);
  const isAdmin = !!user.isAdmin;
  $('#nav-admin').hidden = !isAdmin;
  $('#admin-badge').hidden = !isAdmin;
  updateQuotaFromUser();
}

function updateQuotaFromUser() {
  const user = state.user;
  if (!user) return;
  updateQuota({ used: user.usedBytes, quota: user.quotaBytes });
}

function updateQuota(quota) {
  if (!quota) return;
  const used = Math.max(0, Number(quota.used) || 0);
  const total = Math.max(0, Number(quota.quota) || 0);
  const bar = $('#quota-bar');
  const text = $('#quota-text');
  const detail = $('#quota-detail');
  if (!bar) return;
  if (total > 0) {
    const pct = Math.min(100, (used / total) * 100);
    bar.value = pct;
    bar.classList.toggle('is-warning', pct >= 85 && pct < 95);
    bar.classList.toggle('is-danger', pct >= 95);
    bar.setAttribute('aria-valuetext', `${Math.round(pct)} % utilizado`);
    bar.removeAttribute('aria-valuenow');
    text.textContent = `${Math.round(pct)} %`;
    detail.textContent = `${formatBytes(used)} de ${formatBytes(total)}`;
  } else {
    bar.value = 0;
    bar.classList.remove('is-warning', 'is-danger');
    bar.setAttribute('aria-valuetext', 'Sin límite de almacenamiento');
    text.textContent = 'Sin límite';
    detail.textContent = `${formatBytes(used)} usados`;
  }
}

async function refreshMeQuiet() {
  try {
    const data = await api(EP.me());
    if (data && data.user) {
      state.user = data.user;
      if (data.csrf) {
        state.csrf = data.csrf;
        setCsrf(data.csrf);
      }
      applyUser();
    }
  } catch {
    /* se mantiene el estado anterior */
  }
}

function updateThemeButton() {
  const button = $('#btn-theme');
  if (!button) return;
  button.setAttribute('aria-pressed', currentTheme() === 'light' ? 'true' : 'false');
  button.setAttribute('aria-label', currentTheme() === 'light' ? 'Cambiar a tema oscuro' : 'Cambiar a tema claro');
}

/* ==================================================================== */
/* Eventos del armazón                                                  */
/* ==================================================================== */

function wireShell() {
  const sidebar = $('#sidebar');
  const backdrop = $('#sidebar-backdrop');

  const openSidebar = () => {
    document.body.classList.add('nav-open');
    backdrop.hidden = false;
    $('#btn-sidebar-open').setAttribute('aria-expanded', 'true');
  };
  const closeSidebar = () => {
    document.body.classList.remove('nav-open');
    backdrop.hidden = true;
    $('#btn-sidebar-open').setAttribute('aria-expanded', 'false');
  };

  $('#btn-sidebar-open').addEventListener('click', openSidebar);
  $('#btn-sidebar-close').addEventListener('click', closeSidebar);
  backdrop.addEventListener('click', closeSidebar);
  for (const link of $$('.nav-item')) link.addEventListener('click', closeSidebar);

  $('#btn-theme').addEventListener('click', () => {
    toggleTheme();
    updateThemeButton();
  });

  $('#btn-logout').addEventListener('click', async () => {
    try {
      await api(EP.logout(), { method: 'POST' });
    } catch {
      /* aunque falle, volvemos al login */
    }
    setCsrf('');
    window.location.replace('/login');
  });

  $('#search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const query = $('#search-input').value.trim();
    if (!query) {
      if (currentSection() !== 'files') location.hash = '#/files';
      return;
    }
    location.hash = `#/search/${encodeURIComponent(query)}`;
  });

  wireFilesView();
  wireUploadsPanel();
  wireTrashView();
  wireSharesView();
  wireGlobalDismiss();
}

function wireGlobalDismiss() {
  document.addEventListener('click', (event) => {
    if (state.menu && !state.menu.contains(event.target)) closeMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMenu();
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    if (reason instanceof ApiError) {
      handleError(reason);
      event.preventDefault();
    }
  });
}

function closeMenu() {
  if (state.menu) {
    state.menu.remove();
    state.menu = null;
  }
}

/* ==================================================================== */
/* Router                                                               */
/* ==================================================================== */

function currentSection() {
  const raw = (location.hash || '#/files').replace(/^#/, '');
  const first = raw.split('/').filter(Boolean)[0] || 'files';
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

function decodePart(value) {
  try {
    return decodeURIComponent(value || '');
  } catch {
    return value || '';
  }
}

function showView(name) {
  const names = ['files', 'shared', 'trash', 'search', 'settings', 'admin'];
  for (const view of names) {
    const node = document.getElementById(`view-${view}`);
    if (node) node.hidden = view !== name;
  }
  document.body.classList.remove('nav-open');
  $('#sidebar-backdrop').hidden = true;
  $('#btn-sidebar-open').setAttribute('aria-expanded', 'false');
  const content = $('#contenido');
  if (content) content.focus({ preventScroll: true });
}

function setActiveNav(name) {
  for (const link of $$('.nav-item')) {
    link.classList.toggle('active', link.dataset.nav === name);
  }
}

async function route() {
  closeMenu();
  const raw = (location.hash || '#/files').replace(/^#/, '');
  const parts = raw.split('/').filter(Boolean);
  const section = parts[0] ? decodePart(parts[0]) : 'files';

  if (section === 'files') {
    let folderId = null;
    if (parts[1]) {
      folderId = Number(decodePart(parts[1]));
      if (!Number.isInteger(folderId) || folderId <= 0) {
        location.hash = '#/files';
        return;
      }
    }
    setActiveNav('files');
    showView('files');
    syncSearchInput('');
    await openFolder(folderId);
    return;
  }

  if (section === 'search') {
    const query = decodePart(parts.slice(1).join('/')).trim();
    setActiveNav('');
    showView('search');
    syncSearchInput(query);
    await runSearch(query);
    return;
  }

  if (section === 'shared') {
    setActiveNav('shared');
    showView('shared');
    syncSearchInput('');
    await loadShares();
    return;
  }

  if (section === 'trash') {
    setActiveNav('trash');
    showView('trash');
    syncSearchInput('');
    await loadTrash();
    return;
  }

  if (section === 'settings') {
    setActiveNav('settings');
    showView('settings');
    syncSearchInput('');
    await loadSettings(refreshCtx);
    return;
  }

  if (section === 'admin') {
    if (!state.user || !state.user.isAdmin) {
      toast('No tienes permiso para acceder a la administración.', 'warn');
      location.hash = '#/files';
      return;
    }
    setActiveNav('admin');
    showView('admin');
    syncSearchInput('');
    await loadAdmin(refreshCtx);
    return;
  }

  location.hash = '#/files';
}

function syncSearchInput(value) {
  const input = $('#search-input');
  if (input && input.value !== value) input.value = value;
}

async function refreshActiveView() {
  const section = currentSection();
  if (section === 'files') await openFolder(state.files.folderId);
  else if (section === 'trash') await loadTrash();
  else if (section === 'shared') await loadShares();
  else if (section === 'search') await runSearch(state.searchQuery);
  else if (section === 'settings') await loadSettings(refreshCtx);
  else if (section === 'admin') await loadAdmin(refreshCtx);
  await refreshMeQuiet();
}

/* ==================================================================== */
/* Vista de archivos                                                    */
/* ==================================================================== */

function wireFilesView() {
  const container = $('#files-container');
  const wrap = $('#files-wrap');

  $('#btn-new-folder').addEventListener('click', openNewFolderDialog);
  $('#btn-upload').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (event) => {
    const input = event.target;
    queueFiles(input.files, state.files.folderId);
    input.value = '';
  });
  $('#btn-upload-folder').addEventListener('click', () => $('#folder-input').click());
  $('#folder-input').addEventListener('change', async (event) => {
    const input = event.target;
    const entries = collectInputEntries(input.files);
    input.value = '';
    await queueFileEntries(entries, state.files.folderId);
  });

  $('#sort-select').value = state.sort;
  $('#sort-select').addEventListener('change', (event) => {
    state.sort = event.target.value;
    writeStore(SORT_KEY, state.sort);
    renderFiles();
  });

  updateSortDirectionButton();
  $('#btn-sort-dir').addEventListener('click', () => {
    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    writeStore(SORT_DIR_KEY, state.sortDir);
    updateSortDirectionButton();
    renderFiles();
  });

  setView(state.view, false);
  $('#btn-view-list').addEventListener('click', () => setView('list'));
  $('#btn-view-grid').addEventListener('click', () => setView('grid'));

  $('#btn-sel-clear').addEventListener('click', () => {
    clearSelection();
    updateSelectionUI();
  });
  $('#btn-sel-download').addEventListener('click', downloadSelected);
  $('#btn-sel-move').addEventListener('click', () => {
    const items = selectedItems();
    if (items.length) openMoveDialog(items);
  });  $('#btn-sel-rename').addEventListener('click', () => {
    const files = selectedItems().filter((item) => item.kind === 'file');
    if (!files.length) {
      toast('Selecciona al menos un archivo para renombrar en lote.', 'error');
      return;
    }
    openBulkRenameDialog(files);
  });
  $('#btn-sel-delete').addEventListener('click', () => {
    const items = selectedItems();
    if (items.length) deleteItems(items);
  });

  container.addEventListener('click', handleFilesClick);
  container.addEventListener('dblclick', handleFilesDoubleClick);
  container.addEventListener('change', handleFilesChange);
  container.addEventListener('contextmenu', handleFilesContextMenu);
  container.addEventListener('keydown', handleFilesKeydown);

  wrap.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    state.dragDepth += 1;
    $('#dropzone').hidden = false;
  });
  wrap.addEventListener('dragover', (event) => {
    if (!event.dataTransfer || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  wrap.addEventListener('dragleave', () => {
    state.dragDepth = Math.max(0, state.dragDepth - 1);
    if (!state.dragDepth) $('#dropzone').hidden = true;
  });
  wrap.addEventListener('drop', async (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    state.dragDepth = 0;
    $('#dropzone').hidden = true;
    const entries = await collectDropEntries(event.dataTransfer);
    if (entries.length) await queueFileEntries(entries, state.files.folderId);
  });
  document.addEventListener('dragover', (event) => {
    if (!wrap.contains(event.target)) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    if (!wrap.contains(event.target)) event.preventDefault();
  });
}

function setView(mode, persist = true) {
  state.view = mode === 'grid' ? 'grid' : 'list';
  if (persist) writeStore(VIEW_KEY, state.view);
  const listButton = $('#btn-view-list');
  const gridButton = $('#btn-view-grid');
  if (listButton) listButton.setAttribute('aria-pressed', String(state.view === 'list'));
  if (gridButton) gridButton.setAttribute('aria-pressed', String(state.view === 'grid'));
  if (currentSection() === 'files') renderFiles();
}

function updateSortDirectionButton() {
  const button = $('#btn-sort-dir');
  if (!button) return;
  button.dataset.direction = state.sortDir;
  button.setAttribute(
    'aria-label',
    state.sortDir === 'asc' ? 'Orden ascendente. Cambiar a descendente' : 'Orden descendente. Cambiar a ascendente'
  );
  button.replaceChildren(icon(state.sortDir === 'asc' ? 'arrow-up' : 'arrow-down'));
}

function timeOf(value) {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortedItems(items) {
  const dir = state.sortDir === 'desc' ? -1 : 1;
  const copy = Array.isArray(items) ? items.slice() : [];
  copy.sort((a, b) => {
    const folderA = a.kind === 'folder' ? 0 : 1;
    const folderB = b.kind === 'folder' ? 0 : 1;
    if (folderA !== folderB) return folderA - folderB;
    let cmp = 0;
    if (state.sort === 'size') cmp = (Number(a.size) || 0) - (Number(b.size) || 0);
    else if (state.sort === 'date') cmp = timeOf(a.updatedAt) - timeOf(b.updatedAt);
    else cmp = collator.compare(a.name || '', b.name || '');
    if (cmp === 0) cmp = collator.compare(a.name || '', b.name || '');
    return cmp * dir;
  });
  return copy;
}

function itemKey(item) {
  return `${item.kind}:${item.id}`;
}

function findItem(key) {
  return state.files.items.find((item) => itemKey(item) === key) || null;
}

function isSelected(item) {
  return state.selection.has(itemKey(item));
}

function selectedItems() {
  return state.files.items.filter(isSelected);
}

function clearSelection() {
  state.selection.clear();
}

function updateSelectionUI() {
  const container = $('#files-container');
  const bar = $('#selection-bar');
  const count = state.selection.size;
  if (bar) bar.hidden = count === 0;
  const countEl = $('#selection-count');
  if (countEl) countEl.textContent = count === 1 ? '1 elemento seleccionado' : `${count} elementos seleccionados`;
  if (!container) return;
  for (const box of container.querySelectorAll('input[data-select]')) {
    box.checked = state.selection.has(box.dataset.select);
  }
  for (const node of container.querySelectorAll('[data-key]')) {
    node.classList.toggle('selected', state.selection.has(node.dataset.key));
  }
  const selectAll = container.querySelector('input[data-select-all]');
  if (selectAll) {
    const total = state.files.items.length;
    const selected = state.files.items.filter(isSelected).length;
    selectAll.checked = total > 0 && selected === total;
    selectAll.indeterminate = selected > 0 && selected < total;
  }
}

async function openFolder(folderId) {
  const token = ++state.folderToken;
  state.files.folderId = folderId === null || folderId === undefined ? null : Number(folderId);
  clearSelection();
  updateSelectionUI();
  renderFilesLoading();
  try {
    const data = await api(EP.files(state.files.folderId));
    if (token !== state.folderToken) return;
    state.files.folder = data && data.folder ? data.folder : null;
    state.files.breadcrumb = data && Array.isArray(data.breadcrumb) ? data.breadcrumb : [];
    state.files.items = data && Array.isArray(data.items) ? data.items : [];
    if (data && data.quota) updateQuota(data.quota);
    renderBreadcrumbs();
    renderFiles();
  } catch (err) {
    if (token !== state.folderToken) return;
    handleError(err, 'No se pudo cargar la carpeta.');
    renderFilesError();
  }
}

function renderFilesLoading() {
  const container = $('#files-container');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando archivos…' })
    ])
  );
  renderBreadcrumbs();
}

function renderFilesError() {
  const container = $('#files-container');
  if (!container) return;
  container.replaceChildren(
    emptyState({
      iconName: 'alert-circle',
      title: 'No se pudo cargar la carpeta',
      message: 'Revisa tu conexión e inténtalo de nuevo.',
      actions: [
        { label: 'Reintentar', kind: 'primary', icon: 'refresh', onClick: () => openFolder(state.files.folderId) }
      ]
    })
  );
}

function renderBreadcrumbs() {
  const nav = $('#breadcrumbs');
  if (!nav) return;
  nav.replaceChildren();
  const current = state.files.folder;
  const root = el('a', { class: 'crumb', href: '#/files' }, [icon('cloud'), el('span', { text: 'Mi nube' })]);
  if (!current) {
    root.classList.add('current');
    root.removeAttribute('href');
    root.setAttribute('aria-current', 'page');
  }
  nav.append(root);

  const crumbs = state.files.breadcrumb.filter((crumb) => {
    if (!crumb || crumb.id === null || crumb.id === undefined) return false;
    if (current && Number(crumb.id) === Number(current.id)) return false;
    return true;
  });
  for (const crumb of crumbs) {
    nav.append(el('span', { class: 'crumb-sep', attrs: { 'aria-hidden': 'true' } }, [icon('chevron-right')]));
    nav.append(el('a', { class: 'crumb', href: `#/files/${crumb.id}`, title: crumb.name }, [el('span', { text: crumb.name })]));
  }
  if (current) {
    nav.append(el('span', { class: 'crumb-sep', attrs: { 'aria-hidden': 'true' } }, [icon('chevron-right')]));
    nav.append(el('span', { class: 'crumb current', text: current.name, attrs: { 'aria-current': 'page' } }));
  }
}

function renderFiles() {
  const container = $('#files-container');
  if (!container) return;
  container.replaceChildren();
  const items = sortedItems(state.files.items);
  if (!items.length) {
    container.append(filesEmptyState());
    updateSelectionUI();
    return;
  }
  if (state.view === 'grid') container.append(renderFileGrid(items));
  else container.append(renderFileTable(items));
  updateSelectionUI();
}

function filesEmptyState() {
  return emptyState({
    iconName: 'folder-open',
    title: 'Esta carpeta está vacía',
    message: 'Arrastra archivos o carpetas aquí, o usa los botones para empezar.',
    actions: [
      { label: 'Subir archivos', kind: 'primary', icon: 'upload', onClick: () => $('#file-input').click() },
      { label: 'Subir carpeta', kind: 'ghost', icon: 'folder', onClick: () => $('#folder-input').click() },
      { label: 'Nueva carpeta', kind: 'ghost', icon: 'folder-plus', onClick: openNewFolderDialog }
    ]
  });
}

function visualFor(item) {
  return item.kind === 'folder' ? { icon: 'folder', kind: 'folder' } : fileVisual(item.name, item.mime);
}

function renderFileTable(items) {
  const table = el('table', { class: 'file-table' });
  table.append(el('caption', { class: 'sr-only', text: 'Archivos y carpetas de la carpeta actual' }));

  const selectAll = el('input', {
    attrs: { type: 'checkbox', 'data-select-all': '1', 'aria-label': 'Seleccionar todos los elementos' }
  });
  selectAll.addEventListener('change', () => {
    if (selectAll.checked) items.forEach((item) => state.selection.add(itemKey(item)));
    else clearSelection();
    updateSelectionUI();
  });

  const head = el('thead', {}, [
    el('tr', {}, [
      el('th', { attrs: { scope: 'col' } }, [selectAll]),
      el('th', { attrs: { scope: 'col' } }, [sortHeaderButton('name', 'Nombre')]),
      el('th', { class: 'col-date', attrs: { scope: 'col' } }, [sortHeaderButton('date', 'Modificado')]),
      el('th', { class: 'col-size', attrs: { scope: 'col' } }, [sortHeaderButton('size', 'Tamaño')]),
      el('th', { attrs: { scope: 'col' } }, [el('span', { class: 'sr-only', text: 'Acciones' })])
    ])
  ]);

  const body = el('tbody');
  for (const item of items) {
    const key = itemKey(item);
    const visual = visualFor(item);
    const checkbox = el('input', {
      attrs: { type: 'checkbox', 'data-select': key, 'aria-label': `Seleccionar ${item.name}` }
    });
    checkbox.checked = state.selection.has(key);
    const row = el(
      'tr',
      { class: state.selection.has(key) ? 'selected' : '', attrs: { 'data-key': key, tabindex: '0' } },
      [
        el('td', {}, [checkbox]),
        el('td', {}, [
          el('div', { class: 'cell-name' }, [
            item.kind === 'file' && isImageFile(item.name, item.mime)
              ? el('img', {
                  class: 'row-thumb',
                  attrs: { src: EP.preview(item.id), alt: '', loading: 'lazy', decoding: 'async' }
                })
              : el('span', { class: `row-icon kind-${visual.kind}` }, [icon(visual.icon)]),
            el('button', {
              class: 'name-btn',
              attrs: { type: 'button', 'data-action': 'open', 'data-key': key, title: item.name }
            }, [el('span', { class: 'name-label', text: item.name })])
          ])
        ]),
        el('td', { class: 'cell-meta col-date' }, [item.kind === 'folder' ? formatDate(item.updatedAt) : formatRelative(item.updatedAt)]),
        el('td', { class: 'cell-meta col-size' }, [item.kind === 'folder' ? '—' : formatBytes(item.size)]),
        el('td', {}, [moreButton(item)])
      ]
    );
    body.append(row);
  }
  table.append(head, body);

  const wrap = el('div', { class: 'table-wrap' }, [table]);
  return wrap;
}

function sortHeaderButton(key, label) {
  const active = state.sort === key;
  const button = el('button', {
    class: 'th-sort',
    attrs: {
      type: 'button',
      'aria-label': `Ordenar por ${label.toLowerCase()}`,
      'data-sort-key': key
    }
  }, [el('span', { text: label })]);
  if (active) button.append(icon(state.sortDir === 'asc' ? 'arrow-up' : 'arrow-down'));
  button.setAttribute('aria-pressed', active ? 'true' : 'false');
  button.addEventListener('click', () => {
    if (state.sort === key) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    else {
      state.sort = key;
      state.sortDir = 'asc';
    }
    $('#sort-select').value = state.sort;
    writeStore(SORT_KEY, state.sort);
    writeStore(SORT_DIR_KEY, state.sortDir);
    updateSortDirectionButton();
    renderFiles();
  });
  return button;
}

function moreButton(item) {
  return el('button', {
    class: 'icon-btn',
    attrs: {
      type: 'button',
      'data-action': 'menu',
      'data-key': itemKey(item),
      'aria-haspopup': 'menu',
      'aria-label': `Acciones para ${item.name}`
    }
  }, [icon('more')]);
}

function renderFileGrid(items) {
  const grid = el('div', { class: 'file-grid', attrs: { role: 'list', 'aria-label': 'Archivos y carpetas' } });
  for (const item of items) {
    const key = itemKey(item);
    const visual = visualFor(item);
    const isImage = item.kind === 'file' && isImageFile(item.name, item.mime);
    const checkbox = el('input', {
      attrs: { type: 'checkbox', 'data-select': key, 'aria-label': `Seleccionar ${item.name}` }
    });
    checkbox.checked = state.selection.has(key);
    const headChildren = [checkbox];
    if (!isImage) {
      headChildren.push(el('span', { class: `card-icon kind-${visual.kind}` }, [icon(visual.icon)]));
    }
    headChildren.push(
      el('button', {
        class: 'icon-btn card-more',
        attrs: {
          type: 'button',
          'data-action': 'menu',
          'data-key': key,
          'aria-haspopup': 'menu',
          'aria-label': `Acciones para ${item.name}`
        }
      }, [icon('more')])
    );
    const cardChildren = [el('div', { class: 'file-card-head' }, headChildren)];
    if (isImage) {
      const img = el('img', {
        class: 'card-thumb-img',
        attrs: { src: EP.preview(item.id), alt: '', loading: 'lazy', decoding: 'async' }
      });
      const thumb = el('button', {
        class: 'card-thumb',
        attrs: { type: 'button', 'data-action': 'open', 'data-key': key, 'aria-label': `Abrir vista previa de ${item.name}` }
      }, [img]);
      img.addEventListener('error', () => {
        thumb.replaceChildren(el('span', { class: 'card-thumb-fallback' }, [icon('image')]));
      });
      cardChildren.push(thumb);
    }
    cardChildren.push(
      el('button', {
        class: 'card-name',
        attrs: { type: 'button', 'data-action': 'open', 'data-key': key, title: item.name }
      }, [el('span', { text: item.name })]),
      el('div', { class: 'card-meta' }, [
        el('span', { text: item.kind === 'folder' ? 'Carpeta' : formatBytes(item.size) }),
        el('span', { text: formatRelative(item.updatedAt) })
      ])
    );
    grid.append(
      el('div', {
        class: `file-card${state.selection.has(key) ? ' selected' : ''}`,
        attrs: { 'data-key': key, tabindex: '0', role: 'listitem' }
      }, cardChildren)
    );
  }
  return grid;
}
/* --------------------------- interacción de archivos ------------------ */

function handleFilesClick(event) {
  const actionEl = event.target.closest('[data-action]');
  if (actionEl) {
    event.preventDefault();
    event.stopPropagation();
    const key = actionEl.dataset.key;
    if (actionEl.dataset.action === 'open') {
      const item = findItem(key);
      if (item) openItem(item);
    } else if (actionEl.dataset.action === 'menu') {
      const item = findItem(key);
      if (item) openItemMenu(item, actionEl);
    }
    return;
  }
  const row = event.target.closest('[data-key]');
  if (row && !event.target.closest('input')) return;
}

function handleFilesDoubleClick(event) {
  if (event.target.closest('[data-action], input, label')) return;
  const row = event.target.closest('[data-key]');
  if (!row) return;
  const item = findItem(row.dataset.key);
  if (item) openItem(item);
}

function handleFilesChange(event) {
  const box = event.target.closest('input[data-select]');
  if (!box) return;
  const key = box.dataset.select;
  if (box.checked) state.selection.add(key);
  else state.selection.delete(key);
  updateSelectionUI();
}

function handleFilesContextMenu(event) {
  const row = event.target.closest('[data-key]');
  if (!row) return;
  event.preventDefault();
  const item = findItem(row.dataset.key);
  if (item) openItemMenu(item, { x: event.clientX, y: event.clientY });
}

function handleFilesKeydown(event) {
  const row = event.target.closest('[data-key]');
  if (!row) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    const item = findItem(row.dataset.key);
    if (item) openItem(item);
  } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    event.preventDefault();
    const item = findItem(row.dataset.key);
    if (item) openItemMenu(item, row);
  }
}

async function openItem(item) {
  if (item.kind === 'folder') {
    location.hash = `#/files/${item.id}`;
    return;
  }
  openPreviewDialog(item);
}

async function downloadItem(item) {
  if (!item || item.kind !== 'file') {
    toast('Las carpetas no se pueden descargar.', 'warn');
    return;
  }
  try {
    await downloadFile(EP.download(item.id), item.name);
  } catch (err) {
    handleError(err, `No se pudo descargar «${item.name}».`);
  }
}

async function downloadSelected() {
  const files = selectedItems().filter((item) => item.kind === 'file');
  if (!files.length) {
    toast('Selecciona al menos un archivo. Las carpetas no se pueden descargar.', 'warn');
    return;
  }
  for (const file of files) {
    try {
      await downloadFile(EP.download(file.id), file.name);
    } catch (err) {
      handleError(err, `No se pudo descargar «${file.name}».`);
    }
  }
}

async function deleteItems(items) {
  if (!items.length) return;
  const names = items.slice(0, 5).map((item) => `«${item.name}»`).join(', ');
  const extra = items.length > 5 ? ` y ${items.length - 5} más` : '';
  const ok = await confirmDialog({
    title: 'Mover a la papelera',
    message: `¿Mover ${names}${extra} a la papelera?`,
    detail: 'Podrás restaurarlos desde la papelera mientras se conserve el periodo de retención.',
    confirmLabel: 'Mover a la papelera',
    danger: true
  });
  if (!ok) return;
  let failures = 0;
  for (const item of items) {
    try {
      if (item.kind === 'folder') await api(EP.folder(item.id), { method: 'DELETE' });
      else await api(EP.file(item.id), { method: 'DELETE' });
    } catch (err) {
      failures += 1;
      handleError(err, `No se pudo eliminar «${item.name}».`);
    }
  }
  if (!failures) {
    toast(items.length === 1 ? 'Elemento movido a la papelera.' : `${items.length} elementos movidos a la papelera.`, 'success');
  }
  if (state.selection.size) {
    clearSelection();
    updateSelectionUI();
  }
  await refreshActiveView();
}

/* --------------------------- menú contextual -------------------------- */

function openItemMenu(item, anchor) {
  closeMenu();
  const menu = el('div', { class: 'context-menu', attrs: { role: 'menu', 'aria-label': `Acciones para ${item.name}` } });
  const entries = [];
  if (item.kind === 'folder') {
    entries.push({ label: 'Abrir', icon: 'folder-open', run: () => openItem(item) });
    entries.push({ label: 'Renombrar', icon: 'edit', run: () => openRenameDialog(item) });
    entries.push({ label: 'Mover', icon: 'move', run: () => openMoveDialog([item]) });
    entries.push({ separator: true });
    entries.push({ label: 'Eliminar', icon: 'trash', danger: true, run: () => deleteItems([item]) });
  } else {
    entries.push({ label: 'Abrir', icon: 'eye', run: () => openItem(item) });
    entries.push({ label: 'Descargar', icon: 'download', run: () => downloadItem(item) });
    entries.push({ label: 'Renombrar', icon: 'edit', run: () => openRenameDialog(item) });
    entries.push({ label: 'Mover', icon: 'move', run: () => openMoveDialog([item]) });
    entries.push({ label: 'Compartir', icon: 'share', run: () => openShareDialog(item) });
    entries.push({ label: 'Versiones', icon: 'history', run: () => openVersionsDialog(item) });
    entries.push({ separator: true });
    entries.push({ label: 'Eliminar', icon: 'trash', danger: true, run: () => deleteItems([item]) });
  }

  for (const entry of entries) {
    if (entry.separator) {
      menu.append(el('div', { class: 'menu-sep', attrs: { role: 'separator' } }));
      continue;
    }
    const button = el('button', {
      class: `menu-item${entry.danger ? ' danger' : ''}`,
      attrs: { type: 'button', role: 'menuitem' }
    }, [icon(entry.icon), el('span', { text: entry.label })]);
    button.addEventListener('click', () => {
      closeMenu();
      entry.run();
    });
    menu.append(button);
  }

  document.body.append(menu);
  state.menu = menu;
  positionMenu(menu, anchor);

  const first = menu.querySelector('.menu-item');
  if (first) first.focus();
  menu.addEventListener('keydown', (event) => {
    const items = Array.from(menu.querySelectorAll('.menu-item'));
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1) % items.length].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      closeMenu();
    }
  });
}

function positionMenu(menu, anchor) {
  const rect = menu.getBoundingClientRect();
  let x = 0;
  let y = 0;
  if (anchor && typeof anchor.x === 'number' && typeof anchor.y === 'number') {
    x = anchor.x;
    y = anchor.y;
  } else if (anchor instanceof Element) {
    const box = anchor.getBoundingClientRect();
    x = box.right - rect.width;
    y = box.bottom + 4;
  }
  x = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  y = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.setProperty('--menu-x', `${x}px`);
  menu.style.setProperty('--menu-y', `${y}px`);
}

/* --------------------------- diálogos de archivos --------------------- */

function openNewFolderDialog() {
  const input = el('input', { attrs: { type: 'text', maxlength: '255', autocomplete: 'off', placeholder: 'Mi carpeta' } });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const body = el('form', { class: 'form', attrs: { novalidate: 'novalidate' } }, [
    el('label', { class: 'field' }, [el('span', { text: 'Nombre de la carpeta' }), input]),
    feedback
  ]);
  let handle = null;
  handle = openDialog({
    title: 'Nueva carpeta',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'create',
        label: 'Crear carpeta',
        kind: 'primary',
        icon: 'folder-plus',
        onClick: async () => {
          const name = input.value.trim();
          feedback.textContent = '';
          if (!name) {
            feedback.textContent = 'Escribe un nombre para la carpeta.';
            input.focus();
            return false;
          }
          try {
            const payload = { name };
            if (state.files.folderId !== null && state.files.folderId !== undefined) {
              payload.parentId = state.files.folderId;
            }
            await api(EP.folders(), { method: 'POST', json: payload });
            toast(`Carpeta «${name}» creada.`, 'success');
            await openFolder(state.files.folderId);
            return true;
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              feedback.textContent = 'Ya existe una carpeta o un archivo con ese nombre en esta ubicación.';
              input.focus();
              return false;
            }
            if (err instanceof ApiError && err.code === 'BAD_REQUEST') {
              feedback.textContent = err.message;
              input.focus();
              return false;
            }
            handleError(err, 'No se pudo crear la carpeta.');
            return false;
          }
        }
      }
    ]
  });
  return handle;
}

function openRenameDialog(item) {
  if (!item) return;
  const input = el('input', {
    attrs: { type: 'text', maxlength: '255', autocomplete: 'off' },
    value: item.name
  });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const body = el('form', { class: 'form', attrs: { novalidate: 'novalidate' } }, [
    el('label', { class: 'field' }, [
      el('span', { text: item.kind === 'folder' ? 'Nombre de la carpeta' : 'Nombre del archivo' }),
      input
    ]),
    feedback
  ]);
  let handle = null;
  handle = openDialog({
    title: 'Renombrar',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'rename',
        label: 'Guardar',
        kind: 'primary',
        onClick: async () => {
          const name = input.value.trim();
          feedback.textContent = '';
          if (!name) {
            feedback.textContent = 'El nombre no puede estar vacío.';
            input.focus();
            return false;
          }
          if (name === item.name) return true;
          try {
            const path = item.kind === 'folder' ? EP.folder(item.id) : EP.file(item.id);
            await api(path, { method: 'PATCH', json: { name } });
            toast('Nombre actualizado.', 'success');
            await openFolder(state.files.folderId);
            return true;
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              feedback.textContent = 'Ya existe un elemento con ese nombre en esta ubicación.';
              input.focus();
              return false;
            }
            if (err instanceof ApiError && (err.code === 'BAD_REQUEST' || err.status === 400)) {
              feedback.textContent = err.message;
              input.focus();
              return false;
            }
            handleError(err, 'No se pudo renombrar el elemento.');
            return false;
          }
        }
      }
    ]
  });
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
  return handle;
}

function openMoveDialog(items) {
  const sourceFolders = items.filter((item) => item.kind === 'folder').map((item) => Number(item.id));
  let targetId = state.files.folderId;
  let ancestors = [];
  let currentFolder = null;
  let loading = false;

  const breadcrumb = el('nav', { class: 'breadcrumbs', attrs: { 'aria-label': 'Carpeta destino' } });
  const listBox = el('div', { class: 'stack' });
  const note = el('p', { class: 'muted small' });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const body = el('div', { class: 'stack' }, [breadcrumb, listBox, note, feedback]);
  let handle = null;

  function renderBreadcrumb() {
    breadcrumb.replaceChildren();
    const root = el('button', { class: 'crumb', attrs: { type: 'button' } }, [icon('cloud'), el('span', { text: 'Mi nube' })]);
    root.addEventListener('click', () => load(null));
    if (targetId === null) {
      root.classList.add('current');
      root.setAttribute('aria-current', 'page');
    }
    breadcrumb.append(root);
    for (const ancestor of ancestors) {
      breadcrumb.append(el('span', { class: 'crumb-sep', attrs: { 'aria-hidden': 'true' } }, [icon('chevron-right')]));
      const link = el('button', { class: 'crumb', attrs: { type: 'button' } }, [el('span', { text: ancestor.name })]);
      link.addEventListener('click', () => load(ancestor.id));
      breadcrumb.append(link);
    }
    if (currentFolder && targetId !== null) {
      breadcrumb.append(el('span', { class: 'crumb-sep', attrs: { 'aria-hidden': 'true' } }, [icon('chevron-right')]));
      breadcrumb.append(el('span', { class: 'crumb current', text: currentFolder.name, attrs: { 'aria-current': 'page' } }));
    }
  }

  function validate() {
    const invalid = items.some(
      (item) =>
        item.kind === 'folder' &&
        (Number(item.id) === Number(targetId) || ancestors.some((ancestor) => Number(ancestor.id) === Number(item.id)))
    );
    note.textContent = targetId === null ? 'Destino: Mi nube (raíz)' : `Destino: ${currentFolder ? currentFolder.name : ''}`;
    if (invalid) {
      feedback.textContent = 'No puedes mover una carpeta dentro de sí misma ni de una de sus subcarpetas.';
    } else {
      feedback.textContent = '';
    }
    if (handle && handle.buttons.get('move')) handle.buttons.get('move').disabled = invalid || loading;
  }

  async function load(id) {
    loading = true;
    validate();
    listBox.replaceChildren(
      el('div', { class: 'loading-row' }, [
        el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: 'Cargando carpetas…' })
      ])
    );
    try {
      const data = await api(EP.files(id));
      targetId = data && data.folder ? data.folder.id : null;
      currentFolder = data && data.folder ? data.folder : null;
      const crumbs = data && Array.isArray(data.breadcrumb) ? data.breadcrumb : [];
      ancestors = crumbs.filter((crumb) => crumb && crumb.id !== null && crumb.id !== undefined);
      renderBreadcrumb();
      const folders = (data && Array.isArray(data.items) ? data.items : []).filter(
        (item) => item.kind === 'folder' && !sourceFolders.includes(Number(item.id))
      );
      listBox.replaceChildren();
      if (!folders.length) {
        listBox.append(el('p', { class: 'muted small', text: 'No hay subcarpetas disponibles aquí.' }));
      }
      for (const folder of folders) {
        const button = el('button', { class: 'menu-item', attrs: { type: 'button' } }, [
          icon('folder'),
          el('span', { text: folder.name })
        ]);
        button.addEventListener('click', () => load(folder.id));
        listBox.append(button);
      }
      loading = false;
      validate();
    } catch (err) {
      loading = false;
      handleError(err, 'No se pudo cargar la carpeta destino.');
      listBox.replaceChildren(el('p', { class: 'form-error', text: 'No se pudo cargar la carpeta destino.' }));
      validate();
    }
  }

  handle = openDialog({
    title: items.length === 1 ? `Mover «${items[0].name}»` : `Mover ${items.length} elementos`,
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'move',
        label: 'Mover aquí',
        kind: 'primary',
        icon: 'move',
        onClick: async () => {
          const destination = targetId;
          let failures = 0;
          for (const item of items) {
            try {
              if (item.kind === 'folder') {
                await api(EP.folder(item.id), { method: 'PATCH', json: { parentId: destination } });
              } else {
                await api(EP.file(item.id), { method: 'PATCH', json: { folderId: destination } });
              }
            } catch (err) {
              failures += 1;
              handleError(err, `No se pudo mover «${item.name}».`);
            }
          }
          if (failures) return false;
          toast(items.length === 1 ? 'Elemento movido.' : `${items.length} elementos movidos.`, 'success');
          if (state.selection.size) {
            clearSelection();
            updateSelectionUI();
          }
          await refreshActiveView();
          return true;
        }
      }
    ]
  });

  load(state.files.folderId);
  return handle;
}

function shareUrl(share) {
  if (!share) return '';
  if (share.url) return String(share.url);
  if (share.token) return `${location.origin}/s/${share.token}`;
  return '';
}

function openShareDialog(item) {
  const password = el('input', { attrs: { type: 'password', autocomplete: 'new-password', placeholder: 'Sin contraseña' } });
  const hours = el('input', { attrs: { type: 'number', min: '1', step: '1', placeholder: 'Sin caducidad' } });
  const maxDownloads = el('input', { attrs: { type: 'number', min: '1', step: '1', placeholder: 'Sin límite' } });
  const feedback = el('p', { class: 'form-error', attrs: { role: 'alert' } });
  const result = el('div', { class: 'stack', hidden: true });
  const listBox = el('div', { class: 'stack' });
  const warning = el('div', { class: 'alert' }, [
    icon('warning'),
    el('p', { text: 'La contraseña del enlace no se puede recuperar. Guárdala antes de compartir el enlace.' })
  ]);

  const form = el('form', { class: 'form', attrs: { novalidate: 'novalidate' } }, [
    el('label', { class: 'field' }, [el('span', { text: 'Contraseña (opcional)' }), password]),
    el('label', { class: 'field' }, [el('span', { text: 'Caducidad en horas (opcional)' }), hours]),
    el('label', { class: 'field' }, [el('span', { text: 'Límite de descargas (opcional)' }), maxDownloads]),
    warning,
    feedback
  ]);

  const createButton = el('button', { class: 'btn btn-primary', attrs: { type: 'button' } }, [
    icon('link'),
    el('span', { text: 'Crear enlace' })
  ]);
  const createRow = el('div', {}, [createButton]);
  form.append(createRow);

  const body = el('div', { class: 'stack' }, [
    el('div', { class: 'share-meta' }, [
      el('strong', { text: item.name }),
      el('span', { class: 'muted small', text: `Archivo · ${formatBytes(item.size)}` })
    ]),
    form,
    result,
    el('h3', { text: 'Enlaces de este archivo' }),
    el('p', {
      class: 'muted small',
      text: 'Por seguridad, la URL completa solo se muestra al crear el enlace. Si la pierdes, revoca el enlace y crea uno nuevo.'
    }),
    listBox
  ]);

  const handle = openDialog({
    title: 'Compartir archivo',
    size: 'md',
    body,
    actions: [{ id: 'close', label: 'Cerrar', kind: 'ghost' }]
  });

  async function copyShareLink(url) {
    const ok = await copyText(url);
    if (ok) toast('URL copiada al portapapeles.', 'success');
    else toast('No se pudo copiar automáticamente. Selecciona la URL y cópiala a mano.', 'warn');
  }

  function showResult(url, share) {
    result.hidden = false;
    result.replaceChildren();
    const copyButton = el('button', { class: 'btn btn-ghost', attrs: { type: 'button' } }, [
      icon('copy'),
      el('span', { text: 'Copiar URL' })
    ]);
    copyButton.addEventListener('click', () => copyShareLink(url));
    result.append(
      el('div', { class: 'share-meta' }, [
        el('strong', { text: 'Enlace creado' }),
        el('span', {
          class: 'muted small',
          text: share && share.expiresAt ? `Caduca el ${formatDate(share.expiresAt)}` : 'Sin caducidad'
        })
      ]),
      el('div', { class: 'copy-row' }, [el('code', { class: 'code-box', text: url }), copyButton])
    );
    if (password.value.trim()) {
      result.append(
        el('p', { class: 'muted small', text: 'Comparte la contraseña por un canal distinto al del enlace.' })
      );
    }
  }

  async function loadShareList() {
    listBox.replaceChildren(
      el('div', { class: 'loading-row' }, [
        el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: 'Cargando enlaces…' })
      ])
    );
    try {
      const data = await api(EP.shares());
      const shares = data && Array.isArray(data.shares) ? data.shares : [];
      const identifiesFiles = shares.some((share) => share.fileId !== undefined && share.fileId !== null);
      const visible = identifiesFiles ? shares.filter((share) => Number(share.fileId) === Number(item.id)) : shares;
      listBox.replaceChildren();
      if (!visible.length) {
        listBox.append(el('p', { class: 'muted small', text: 'Todavía no hay enlaces para este archivo.' }));
        return;
      }
      for (const share of visible) {
        const url = shareUrl(share);
        const title = url || (share.name ? String(share.name) : 'Enlace activo');
        const metaParts = [
          share.expiresAt ? `Caduca el ${formatDate(share.expiresAt)}` : 'Sin caducidad',
          share.maxDownloads ? `${share.downloadCount || 0}/${share.maxDownloads} descargas` : 'Sin límite de descargas'
        ];
        if (!url) metaParts.push('URL no recuperable');
        const main = el('div', { class: 'share-item-main' }, [
          el('strong', { class: 'break-all', text: title }),
          el('span', { class: 'muted small', text: metaParts.join(' · ') })
        ]);
        const copyButton = url
          ? el('button', { class: 'btn btn-ghost btn-sm', attrs: { type: 'button' } }, [
              icon('copy'),
              el('span', { text: 'Copiar' })
            ])
          : null;
        const revokeButton = el('button', { class: 'btn btn-danger-ghost btn-sm', attrs: { type: 'button' } }, [
          icon('trash'),
          el('span', { text: 'Revocar' })
        ]);
        const row = el('div', { class: 'share-item' }, [
          main,
          el('div', { class: 'btn-row' }, copyButton ? [copyButton, revokeButton] : [revokeButton])
        ]);
        if (copyButton) copyButton.addEventListener('click', () => copyShareLink(url));
        revokeButton.addEventListener('click', async () => {
          const ok = await confirmDialog({
            title: 'Revocar enlace',
            message: '¿Revocar este enlace? Dejará de funcionar inmediatamente.',
            confirmLabel: 'Revocar',
            danger: true
          });
          if (!ok) return;
          try {
            await api(EP.share(share.id), { method: 'DELETE' });
            toast('Enlace revocado.', 'success');
            await loadShareList();
          } catch (err) {
            handleError(err, 'No se pudo revocar el enlace.');
          }
        });
        listBox.append(row);
      }
    } catch (err) {
      listBox.replaceChildren(el('p', { class: 'form-error', text: 'No se pudieron cargar los enlaces.' }));
      handleError(err, 'No se pudieron cargar los enlaces.');
    }
  }

  async function createShare() {
    feedback.textContent = '';
    const payload = { fileId: Number(item.id) };
    const passwordValue = password.value.trim();
    if (passwordValue) payload.password = passwordValue;
    const hoursValue = hours.value.trim();
    if (hoursValue) {
      const parsed = Number(hoursValue);
      if (!Number.isFinite(parsed) || parsed < 1) {
        feedback.textContent = 'La caducidad debe ser un número de horas mayor que cero.';
        return;
      }
      payload.expiresInHours = Math.floor(parsed);
    }
    const maxValue = maxDownloads.value.trim();
    if (maxValue) {
      const parsed = Number(maxValue);
      if (!Number.isFinite(parsed) || parsed < 1) {
        feedback.textContent = 'El límite de descargas debe ser un número mayor que cero.';
        return;
      }
      payload.maxDownloads = Math.floor(parsed);
    }
    setButtonBusy(createButton, true);
    try {
      const data = await api(EP.shares(), { method: 'POST', json: payload });
      const share = data && data.share ? data.share : data;
      const url = shareUrl(share);
      showResult(url, share);
      toast('Enlace creado.', 'success');
      await loadShareList();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 400 || err.status === 404)) feedback.textContent = err.message;
      else handleError(err, 'No se pudo crear el enlace.');
    } finally {
      setButtonBusy(createButton, false);
    }
  }

  createButton.addEventListener('click', createShare);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    createShare();
  });

  loadShareList();
  return handle;
}

function openVersionsDialog(item) {
  const listBox = el('div', { class: 'stack' }, [
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando versiones…' })
    ])
  ]);
  const body = el('div', { class: 'stack' }, [
    el('p', {
      class: 'muted small',
      text: 'Restaurar una versión anterior la convierte en la versión actual. Las versiones se conservan según la configuración del servidor.'
    }),
    listBox
  ]);
  const handle = openDialog({
    title: `Versiones de «${item.name}»`,
    body,
    actions: [{ id: 'close', label: 'Cerrar', kind: 'ghost' }]
  });

  async function load() {
    try {
      const data = await api(EP.versions(item.id));
      const versions = data && Array.isArray(data.versions) ? data.versions.slice() : [];
      versions.sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0));
      if (!versions.length) {
        listBox.replaceChildren(el('p', { class: 'muted', text: 'No hay versiones disponibles.' }));
        return;
      }
      const bodyRows = el('tbody');
      for (const version of versions) {
        const isCurrent = !!version.current;
        const restoreButton = el('button', { class: 'btn btn-ghost btn-sm', attrs: { type: 'button' } }, [
          icon('restore'),
          el('span', { text: 'Restaurar' })
        ]);
        restoreButton.disabled = isCurrent;
        restoreButton.addEventListener('click', async () => {
          const ok = await confirmDialog({
            title: 'Restaurar versión',
            message: `¿Restaurar la versión ${version.version} de «${item.name}»?`,
            detail: 'La versión actual se conservará en el historial.',
            confirmLabel: 'Restaurar',
            danger: false
          });
          if (!ok) return;
          setButtonBusy(restoreButton, true);
          try {
            await api(EP.restoreVersion(item.id, version.version), { method: 'POST' });
            toast('Versión restaurada.', 'success');
            await load();
            await refreshActiveView();
          } catch (err) {
            handleError(err, 'No se pudo restaurar la versión.');
          } finally {
            setButtonBusy(restoreButton, false);
          }
        });
        bodyRows.append(
          el('tr', {}, [
            el('td', { class: 'num' }, [
              el('span', { text: `v${version.version}` }),
              isCurrent ? el('span', { class: 'badge badge-success', text: 'Actual' }) : null
            ]),
            el('td', { text: formatDate(version.createdAt) }),
            el('td', { class: 'num', text: formatBytes(version.size) }),
            el('td', {}, [restoreButton])
          ])
        );
      }
      const table = el('table', { class: 'data-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { attrs: { scope: 'col' }, text: 'Versión' }),
            el('th', { attrs: { scope: 'col' }, text: 'Fecha' }),
            el('th', { attrs: { scope: 'col' }, text: 'Tamaño' }),
            el('th', { attrs: { scope: 'col' } }, [el('span', { class: 'sr-only', text: 'Acciones' })])
          ])
        ]),
        bodyRows
      ]);
      listBox.replaceChildren(el('div', { class: 'table-wrap' }, [table]));
    } catch (err) {
      listBox.replaceChildren(el('p', { class: 'form-error', text: 'No se pudieron cargar las versiones.' }));
      handleError(err, 'No se pudieron cargar las versiones.');
    }
  }

  load();
  return handle;
}

function previewUnavailable(item, message) {
  return emptyState({
    iconName: 'file',
    title: 'Vista previa no disponible',
    message,
    actions: [
      { label: 'Descargar archivo', kind: 'primary', icon: 'download', onClick: () => downloadItem(item) }
    ]
  });
}

function openPreviewDialog(item) {
  const folderFiles = sortedItems(state.files.items.filter((entry) => entry.kind === 'file'));
  const fileList = folderFiles.slice();
  if (!fileList.some((entry) => itemKey(entry) === itemKey(item))) fileList.unshift(item);
  let currentIndex = Math.max(0, fileList.findIndex((entry) => itemKey(entry) === itemKey(item)));
  let current = fileList[currentIndex] || item;
  let renderToken = 0;

  const navInfo = el('span', { class: 'muted small preview-counter' });
  const content = el('div', { class: 'stack' }, [previewLoading()]);
  const body = el('div', { class: 'stack' }, [navInfo, content]);
  const handle = openDialog({
    title: current.name,
    size: 'lg',
    body,
    actions: [
      {
        id: 'prev',
        label: 'Anterior',
        kind: 'ghost',
        icon: 'chevron-left',
        onClick: () => {
          navigate(-1);
          return false;
        }
      },
      {
        id: 'next',
        label: 'Siguiente',
        kind: 'ghost',
        icon: 'chevron-right',
        onClick: () => {
          navigate(1);
          return false;
        }
      },
      {
        id: 'download',
        label: 'Descargar',
        kind: 'ghost',
        icon: 'download',
        onClick: async () => {
          await downloadItem(current);
          return false;
        }
      },
      {
        id: 'open-tab',
        label: 'Abrir en pestaña',
        kind: 'ghost',
        icon: 'external',
        onClick: () => {
          openInTab();
          return false;
        }
      },
      { id: 'close', label: 'Cerrar', kind: 'primary' }
    ]
  });
  const titleEl = handle.dialog.querySelector('.dialog-title');
  const prevButton = handle.buttons.get('prev');
  const nextButton = handle.buttons.get('next');
  const openTabButton = handle.buttons.get('open-tab');
  if (handle.footer && navInfo) handle.footer.prepend(navInfo);

  function navigate(delta) {
    const nextIndex = currentIndex + delta;
    if (nextIndex < 0 || nextIndex >= fileList.length) return;
    currentIndex = nextIndex;
    current = fileList[currentIndex];
    render();
  }

  function updateChrome() {
    if (titleEl) titleEl.textContent = current.name;
    navInfo.textContent = fileList.length > 1 ? `${currentIndex + 1} / ${fileList.length}` : '';
    const many = fileList.length > 1;
    if (prevButton) {
      prevButton.hidden = !many;
      prevButton.disabled = currentIndex <= 0;
    }
    if (nextButton) {
      nextButton.hidden = !many;
      nextButton.disabled = currentIndex >= fileList.length - 1;
    }
    if (openTabButton) {
      openTabButton.hidden = !(isPdfFile(current.name, current.mime) || isOfficeFile(current.name, current.mime));
    }
  }

  function openInTab() {
    if (isPdfFile(current.name, current.mime)) {
      window.open(EP.preview(current.id), '_blank', 'noopener');
    } else if (isOfficeFile(current.name, current.mime)) {
      window.open(EP.previewPdf(current.id), '_blank', 'noopener');
    }
  }

  function stillOpen(token) {
    return token === renderToken && handle.dialog.open;
  }

  function render() {
    const token = ++renderToken;
    updateChrome();
    content.replaceChildren(previewLoading());
    (async () => {
      try {
        if (isImageFile(current.name, current.mime)) {
          const img = el('img', { class: 'preview-image', attrs: { src: EP.preview(current.id), alt: current.name } });
          img.addEventListener('error', () => {
            if (!stillOpen(token)) return;
            content.replaceChildren(previewUnavailable(current, 'No se pudo mostrar la imagen.'));
          });
          content.replaceChildren(img);
          return;
        }
        if (isPdfFile(current.name, current.mime)) {
          const probe = await probeFrameHeaders(EP.preview(current.id));
          if (!stillOpen(token)) return;
          if (probe.status >= 400) {
            content.replaceChildren(previewUnavailable(current, 'No se pudo preparar la vista previa del PDF.'));
            return;
          }
          if (probe.xFrameOptions && /deny/i.test(probe.xFrameOptions)) {
            content.replaceChildren(
              previewUnavailable(
                current,
                'El servidor no permite mostrar el PDF dentro del panel. Usa «Abrir en pestaña» para verlo o descarga el archivo.'
              )
            );
            return;
          }
          content.replaceChildren(
            el('iframe', { class: 'preview-frame', attrs: { src: EP.preview(current.id), title: `Vista previa de ${current.name}` } }),
            el('p', { class: 'muted small', text: 'Si el PDF no se muestra, usa «Abrir en pestaña».' })
          );
          return;
        }
        if (isOfficeFile(current.name, current.mime)) {
          let available = true;
          try {
            const check = await api(EP.previewPdf(current.id) + '?check=1');
            available = !!(check && check.available);
          } catch (err) {
            if (err instanceof ApiError && err.status === 404) available = false;
          }
          if (!stillOpen(token)) return;
          if (!available) {
            content.replaceChildren(
              previewUnavailable(
                current,
                'Para ver documentos de Word, Excel o PowerPoint hay que instalar Microsoft Office o LibreOffice en el servidor. Mientras tanto, descarga el archivo para abrirlo.'
              )
            );
            return;
          }
          const officeFrame = el('iframe', {
            class: 'preview-frame',
            attrs: { src: EP.previewPdf(current.id), title: `Vista previa de ${current.name}` }
          });
          const officeLoading = previewLoading('Generando vista previa del documento… puede tardar unos segundos.');
          officeFrame.addEventListener('load', () => {
            if (stillOpen(token)) officeLoading.remove();
          });
          content.replaceChildren(
            officeLoading,
            officeFrame,
            el('p', { class: 'muted small', text: 'Si no se muestra, descarga el archivo para abrirlo.' })
          );
          return;
        }
        if (isVideoFile(current.name, current.mime)) {
          const video = el('video', { class: 'preview-media', attrs: { src: EP.preview(current.id), controls: 'controls', preload: 'metadata' } });
          video.addEventListener('error', () => {
            if (!stillOpen(token)) return;
            content.replaceChildren(
              previewUnavailable(current, 'El navegador no puede reproducir este formato de vídeo. Descárgalo para verlo con tu reproductor.')
            );
          });
          content.replaceChildren(
            video,
            el('p', {
              class: 'muted small',
              text: 'Formatos que el navegador suele reproducir: MP4 (H.264), WebM y, en algunos equipos, MOV/M4V. Si no se reproduce, descarga el archivo.'
            })
          );
          return;
        }
        if (isAudioFile(current.name, current.mime)) {
          const audio = el('audio', { attrs: { src: EP.preview(current.id), controls: 'controls', preload: 'metadata' } });
          audio.addEventListener('error', () => {
            if (!stillOpen(token)) return;
            content.replaceChildren(previewUnavailable(current, 'El navegador no puede reproducir este formato de audio. Descárgalo para escucharlo.'));
          });
          content.replaceChildren(audio, el('p', { class: 'muted small', text: 'Si no se reproduce, descarga el archivo.' }));
          return;
        }
        if (isTextFile(current.name, current.mime) && Number(current.size) <= 2 * 1024 * 1024) {
          const data = await fetchText(EP.preview(current.id));
          if (!stillOpen(token)) return;
          content.replaceChildren(el('pre', { class: 'preview-text', text: data.text || '(archivo vacío)' }));
          return;
        }
        if (!stillOpen(token)) return;
        content.replaceChildren(
          previewUnavailable(
            current,
            Number(current.size) > 2 * 1024 * 1024
              ? 'El archivo es demasiado grande para previsualizarlo como texto.'
              : 'Este tipo de archivo no se puede previsualizar.'
          )
        );
      } catch (err) {
        if (!stillOpen(token)) return;
        content.replaceChildren(
          previewUnavailable(current, err && err.status === 404 ? 'El archivo ya no está disponible.' : 'No se pudo cargar la vista previa.')
        );
        if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 401)) handleError(err);
      }
    })();
  }

  handle.dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const target = event.target;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    event.preventDefault();
    navigate(event.key === 'ArrowLeft' ? -1 : 1);
  });

  render();
  return handle;
}

function previewLoading(message) {
  return el('div', { class: 'loading-row preview-loading' }, [
    el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
    el('span', { text: message || 'Preparando la vista previa…' })
  ]);
}
/* ==================================================================== */
/* Subidas por trozos                                                   */
/* ==================================================================== */

function wireUploadsPanel() {
  const list = $('#uploads-list');
  list.addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-upload-action]');
    if (!actionEl) return;
    const key = actionEl.dataset.uploadKey;
    const item = state.uploads.find((upload) => upload.key === key);
    if (!item) return;
    if (actionEl.dataset.uploadAction === 'cancel') cancelUpload(item);
    else if (actionEl.dataset.uploadAction === 'retry') retryUpload(item);
    else if (actionEl.dataset.uploadAction === 'remove') removeUpload(item);
  });
  $('#btn-uploads-hide').addEventListener('click', () => {
    state.uploadsHidden = true;
    renderUploads();
  });
}

function queueFiles(fileList, folderId, displayName, options = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  state.uploadsHidden = false;
  for (const file of files) {
    state.uploads.push({
      key: `u${++state.uploadSeq}`,
      file,
      name: file.name,
      displayName: displayName || file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      folderId: folderId === undefined ? null : folderId,
      status: 'queued',
      uploaded: 0,
      speed: 0,
      error: '',
      retries: 0,
      uploadId: null,
      controller: null,
      canceled: false,
      overwriteAll: !!(options && options.overwriteAll)
    });
  }
  scheduleUploadsRender();
  runUploads();
}

/* ---- Subida de carpetas completas ----------------------------------------
   Se recorre el árbol (arrastrar y soltar o selector de carpeta), se crean
   las carpetas que falten en el servidor y se encola cada archivo en su
   carpeta. Los nombres repetidos se resuelven con el flujo normal de subida
   (aviso de sobrescritura). */

function collectInputEntries(fileList) {
  const entries = [];
  for (const file of Array.from(fileList || [])) {
    const relative = typeof file.webkitRelativePath === 'string' ? file.webkitRelativePath : '';
    const parts = relative.split('/').filter(Boolean);
    entries.push({ file, path: parts.slice(0, -1) });
  }
  return entries;
}

async function walkDropEntry(entry, path) {
  if (!entry) return [];
  if (entry.isFile) {
    try {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      return [{ file, path }];
    } catch {
      return [];
    }
  }
  if (!entry.isDirectory) return [];
  const reader = entry.createReader();
  const children = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch || !batch.length) break;
    children.push(...batch);
  }
  const result = [];
  for (const child of children) {
    result.push(...(await walkDropEntry(child, path.concat([entry.name]))));
  }
  return result;
}

async function collectDropEntries(dataTransfer) {
  const items = Array.from((dataTransfer && dataTransfer.items) || []);
  if (items.length) {
    const tasks = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry) {
        tasks.push(walkDropEntry(entry, []));
      } else {
        const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
        if (file) tasks.push(Promise.resolve([{ file, path: [] }]));
      }
    }
    const results = await Promise.all(tasks);
    return results.flat();
  }
  return Array.from((dataTransfer && dataTransfer.files) || []).map((file) => ({ file, path: [] }));
}

async function queueFileEntries(entries, baseFolderId) {
  const list = (entries || []).filter((entry) => entry && entry.file);
  if (!list.length) return;
  const hasFolders = list.some((entry) => entry.path && entry.path.length);
  if (!hasFolders) {
    queueFiles(list.map((entry) => entry.file), baseFolderId);
    return;
  }
  const folderUploadMode = await askFolderUploadMode();
  if (!folderUploadMode) return;
  const overwriteAll = folderUploadMode === 'overwrite';
  toast('Preparando carpetas…', 'info', 2500);
  const cache = new Map();
  const baseId = baseFolderId === undefined ? null : baseFolderId;
  let failed = 0;
  for (const entry of list) {
    try {
      const folderId = await ensureFolderPath(entry.path || [], baseId, cache);
      const relative = (entry.path || []).concat([entry.file.name]).join('/');
      queueFiles([entry.file], folderId, relative, { overwriteAll });
    } catch (err) {
      failed += 1;
      handleError(err, `No se pudo preparar la carpeta para «${entry.file.name}».`);
    }
  }
  if (failed) toast(`${failed} archivo(s) no se pudieron preparar.`, 'error');
}

async function ensureFolderPath(pathParts, baseFolderId, cache) {
  let parent = baseFolderId === undefined ? null : baseFolderId;
  for (const rawName of pathParts || []) {
    const name = String(rawName || '').trim();
    if (!name) continue;
    const key = `${parent === null ? 'raiz' : parent}|${name}`;
    if (cache.has(key)) {
      parent = cache.get(key);
      continue;
    }
    const folderId = await ensureFolder(parent, name);
    cache.set(key, folderId);
    parent = folderId;
  }
  return parent;
}

async function ensureFolder(parentId, name) {
  const listing = await api(EP.files(parentId));
  const items = (listing && listing.items) || [];
  const lower = String(name).toLowerCase();
  const found = items.find(
    (item) => item.kind === 'folder' && (item.name === name || String(item.name).toLowerCase() === lower)
  );
  if (found) return found.id;
  const payload = { name };
  if (parentId !== null && parentId !== undefined) payload.parentId = parentId;
  try {
    const created = await api(EP.folders(), { method: 'POST', json: payload });
    const folder = created && created.folder ? created.folder : null;
    if (folder && folder.id !== undefined) return folder.id;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 409)) throw err;
  }
  const again = await api(EP.files(parentId));
  const retryItems = (again && again.items) || [];
  const createdFolder = retryItems.find(
    (item) => item.kind === 'folder' && (item.name === name || String(item.name).toLowerCase() === lower)
  );
  if (createdFolder) return createdFolder.id;
  throw new ApiError('CONFLICT', 'Ya existe un archivo con el nombre de la carpeta.', 409);
}

function scheduleUploadsRender() {
  if (uploadsRenderTimer) return;
  uploadsRenderTimer = setTimeout(() => {
    uploadsRenderTimer = null;
    renderUploads();
  }, 120);
}

function uploadStatusText(item) {
  switch (item.status) {
    case 'queued':
      return 'En cola';
    case 'initializing':
      return 'Iniciando';
    case 'uploading':
      return item.retries ? `Subiendo (reintento ${item.retries}/3)` : 'Subiendo';
    case 'completing':
      return 'Verificando';
    case 'done':
      return 'Completado';
    case 'canceled':
      return 'Cancelado';
    case 'error':
      return 'Error';
    default:
      return '';
  }
}

function uploadProgress(item) {
  if (item.size <= 0) return item.status === 'done' ? 100 : 0;
  return Math.min(100, Math.round((Math.min(item.uploaded, item.size) / item.size) * 100));
}

function uploadRow(item) {
  const visual = fileVisual(item.name, item.mime);
  const pct = uploadProgress(item);
  const status = el('span', { class: `upload-status ${item.status}`, text: uploadStatusText(item) });
  const stats = el('span', {
    class: 'upload-stats',
    text: `${formatBytes(Math.min(item.uploaded, item.size))} de ${formatBytes(item.size)} · ${pct} %${
      item.speed > 0 && ACTIVE_UPLOAD_STATES.has(item.status) ? ` · ${formatSpeed(item.speed)}` : ''
    }`
  });
  const controls = el('span', { class: 'btn-row' });
  if (ACTIVE_UPLOAD_STATES.has(item.status) && item.status !== 'queued') {
    controls.append(
      el(
        'button',
        {
          class: 'btn btn-ghost btn-sm',
          attrs: { type: 'button', 'data-upload-action': 'cancel', 'data-upload-key': item.key }
        },
        [icon('close'), el('span', { text: 'Cancelar' })]
      )
    );
  } else if (item.status === 'queued') {
    controls.append(
      el(
        'button',
        {
          class: 'btn btn-ghost btn-sm',
          attrs: { type: 'button', 'data-upload-action': 'cancel', 'data-upload-key': item.key }
        },
        [icon('close'), el('span', { text: 'Quitar' })]
      )
    );
  } else if (item.status === 'error' || item.status === 'canceled') {
    controls.append(
      el(
        'button',
        {
          class: 'btn btn-ghost btn-sm',
          attrs: { type: 'button', 'data-upload-action': 'retry', 'data-upload-key': item.key }
        },
        [icon('refresh'), el('span', { text: 'Reintentar' })]
      ),
      el(
        'button',
        {
          class: 'btn btn-ghost btn-sm',
          attrs: { type: 'button', 'data-upload-action': 'remove', 'data-upload-key': item.key }
        },
        [icon('close'), el('span', { text: 'Quitar' })]
      )
    );
  } else {
    controls.append(
      el(
        'button',
        {
          class: 'btn btn-ghost btn-sm',
          attrs: { type: 'button', 'data-upload-action': 'remove', 'data-upload-key': item.key }
        },
        [icon('check'), el('span', { text: 'Quitar' })]
      )
    );
  }

  const progress = el('progress', { attrs: { max: '100', value: String(pct) } });
  const extra = item.error ? el('span', { class: 'upload-status error', text: item.error }) : null;
  return el('li', { class: 'upload-item' }, [
    el('div', { class: 'upload-name' }, [
      icon(visual.icon),
      el('span', { text: item.displayName || item.name, title: item.displayName || item.name })
    ]),
    el('div', {}, [status]),
    el('div', { class: 'upload-progress-row' }, [progress, stats]),
    extra ? el('div', { class: 'upload-stats' }, [extra]) : null,
    el('div', { class: 'upload-progress-row' }, [controls])
  ]);
}

function renderUploads() {
  const panel = $('#uploads-panel');
  const list = $('#uploads-list');
  if (!panel || !list) return;
  if (!state.uploads.length) {
    panel.hidden = true;
    list.replaceChildren();
    return;
  }
  const totalBytes = state.uploads.reduce((sum, item) => sum + Math.max(0, item.size), 0);
  const uploadedBytes = state.uploads.reduce((sum, item) => sum + Math.min(item.size, item.uploaded || 0), 0);
  const pct = totalBytes > 0 ? Math.round((uploadedBytes / totalBytes) * 100) : 0;
  const active = state.uploads.filter((item) => ACTIVE_UPLOAD_STATES.has(item.status)).length;
  const done = state.uploads.filter((item) => item.status === 'done').length;
  const errors = state.uploads.filter((item) => item.status === 'error').length;
  $('#uploads-global').value = pct;
  $('#uploads-summary').textContent = [
    `${active} en curso`,
    `${done} completadas`,
    errors ? `${errors} con error` : ''
  ]
    .filter(Boolean)
    .join(' · ');
  list.replaceChildren(...state.uploads.map(uploadRow));
  panel.hidden = state.uploadsHidden;
}

async function runUploads() {
  if (state.uploadsRunning) return;
  state.uploadsRunning = true;
  try {
    for (;;) {
      const item = state.uploads.find((upload) => upload.status === 'queued');
      if (!item) break;
      await uploadItem(item);
    }
  } finally {
    state.uploadsRunning = false;
    renderUploads();
  }
}

async function uploadItem(item) {
  item.status = 'initializing';
  item.error = '';
  item.uploaded = 0;
  item.speed = 0;
  item.retries = 0;
  item.canceled = false;
  item.controller = new AbortController();
  scheduleUploadsRender();
  try {
    const result = await performUpload(item);
    item.status = 'done';
    item.uploaded = item.size;
    item.speed = 0;
    item.uploadId = null;
    const name = result && result.file && result.file.name ? result.file.name : item.name;
    toast(`«${name}» se subió correctamente.`, 'success');
    scheduleFolderRefresh();
  } catch (err) {
    if (item.canceled || (err instanceof ApiError && err.code === 'ABORTED')) {
      item.status = 'canceled';
    } else {
      item.status = 'error';
      item.error = err && err.message ? err.message : 'No se pudo subir el archivo.';
      handleError(err, `No se pudo subir «${item.name}».`);
    }
    if (item.uploadId) {
      try {
        await api(EP.uploadCancel(item.uploadId), { method: 'DELETE' });
      } catch {
        /* la subida se descarta igualmente */
      }
      item.uploadId = null;
    }
  } finally {
    item.controller = null;
    scheduleUploadsRender();
  }
}

async function performUpload(item) {
  let targetFileId = null;
  let targetVersion = null;
  for (let round = 0; round < 3; round += 1) {
    const initPayload = {
      name: item.name,
      folderId: item.folderId,
      size: item.size,
      mime: item.mime
    };
    if (targetFileId !== null) {
      initPayload.fileId = targetFileId;
      initPayload.baseVersion = targetVersion;
    }
    let init;
    try {
      init = await withRetry(
        () => api(EP.uploadInit(), { method: 'POST', json: initPayload, signal: item.controller.signal }),
        item
      );
    } catch (err) {
      const serverFile = getServerFile(err);
      if (err instanceof ApiError && err.code === 'CONFLICT' && serverFile && round < 2) {
        const overwrite = item.overwriteAll ? true : await askOverwrite(item, serverFile);
        if (!overwrite) throw new ApiError('ABORTED', 'Subida cancelada', 0);
        targetFileId = serverFile.id;
        targetVersion = serverFile.version;
        continue;
      }
      throw err;
    }

    item.uploadId = init.uploadId;
    item.chunkSize = Number(init.chunkSize) > 0 ? Number(init.chunkSize) : 1048576;
    item.totalChunks =
      Number.isInteger(init.totalChunks) && init.totalChunks > 0
        ? init.totalChunks
        : Math.max(1, Math.ceil(item.size / item.chunkSize));
    item.nextChunk = Number.isInteger(init.nextChunk) && init.nextChunk >= 0 ? init.nextChunk : 0;
    item.status = 'uploading';
    scheduleUploadsRender();

    await sendChunks(item, init);
    item.status = 'completing';
    scheduleUploadsRender();

    try {
      const data = await withRetry(
        () => api(EP.uploadComplete(item.uploadId), { method: 'POST', signal: item.controller.signal }),
        item
      );
      return data;
    } catch (err) {
      const serverFile = getServerFile(err);
      if (err instanceof ApiError && err.code === 'CONFLICT' && serverFile && round < 2) {
        const overwrite = item.overwriteAll ? true : await askOverwrite(item, serverFile);
        if (!overwrite) throw new ApiError('ABORTED', 'Subida cancelada', 0);
        targetFileId = serverFile.id;
        targetVersion = serverFile.version;
        continue;
      }
      throw err;
    }
  }
  throw new ApiError('CONFLICT', 'No se pudo resolver el conflicto de nombre tras varios intentos.', 409);
}

async function sendChunks(item, init) {
  const chunkSize = item.chunkSize;
  let startIndex = Number.isInteger(init.nextChunk) && init.nextChunk >= 0 ? init.nextChunk : 0;
  if (startIndex >= item.totalChunks) startIndex = 0;
  item.uploaded = Math.min(item.size, startIndex * chunkSize);
  let lastTime = Date.now();
  let lastBytes = item.uploaded;

  for (let index = startIndex; index < item.totalChunks; index += 1) {
    if (item.canceled) throw new ApiError('ABORTED', 'Subida cancelada', 0);
    const start = index * chunkSize;
    const end = Math.min(item.size, start + chunkSize);
    const chunk = item.file.slice(start, end);
    await withRetry(
      () =>
        api(EP.uploadChunk(item.uploadId, index), {
          method: 'PUT',
          body: chunk,
          headers: { 'Content-Type': 'application/octet-stream' },
          signal: item.controller.signal
        }),
      item
    );
    item.uploaded = end;
    const now = Date.now();
    if (now - lastTime >= 250) {
      const instant = (item.uploaded - lastBytes) / ((now - lastTime) / 1000);
      item.speed = item.speed > 0 ? item.speed * 0.65 + instant * 0.35 : instant;
      lastTime = now;
      lastBytes = item.uploaded;
    }
    scheduleUploadsRender();
  }
  item.uploaded = item.size;
}

function getServerFile(err) {
  if (!err || !err.data) return null;
  const data = err.data;
  return (
    data.serverFile ||
    (data.error && data.error.serverFile) ||
    (data.error && data.error.extra && data.error.extra.serverFile) ||
    (data.extra && data.extra.serverFile) ||
    null
  );
}

function askOverwrite(item, serverFile) {
  const detail = el('p', {
    class: 'muted',
    text: `«${serverFile.name || item.name}» ya existe (${formatBytes(serverFile.size)}).`
  });
  const body = el('div', { class: 'stack' }, [
    el('p', { text: 'Ya existe un archivo con ese nombre en esta carpeta.' }),
    detail,
    el('p', {
      class: 'muted small',
      text: 'Si sobrescribes, la versión actual se conservará en el historial de versiones y podrás restaurarla.'
    })
  ]);
  const handle = openDialog({
    title: 'Archivo duplicado',
    size: 'sm',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar subida', kind: 'ghost' },
      { id: 'overwrite', label: 'Sobrescribir', kind: 'primary', onClick: () => true }
    ]
  });
  return handle.closed.then((result) => !!result && result.action === 'overwrite');
}

async function askFolderUploadMode() {
  const body = el('div', { class: 'stack' }, [
    el('p', { text: 'Vas a subir una carpeta completa. Si ya existen archivos con el mismo nombre en el servidor, ¿qué quieres que haga?' }),
    el('p', {
      class: 'muted small',
      text: 'Reemplazar todo guarda una nueva versión de cada archivo repetido (la versión anterior queda en el historial). Preguntar te mostrará un aviso por cada conflicto.'
    })
  ]);
  const handle = openDialog({
    title: 'Subir carpeta',
    size: 'sm',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      { id: 'ask', label: 'Preguntar', kind: 'ghost' },
      { id: 'overwrite', label: 'Reemplazar todo', kind: 'primary' }
    ]
  });
  const result = await handle.closed;
  if (!result) return null;
  return result.action === 'overwrite' ? 'overwrite' : result.action === 'ask' ? 'ask' : null;
}

function splitFileName(name) {
  const text = String(name || '');
  const ext = extensionOf(text);
  if (!ext) return { base: text, extension: '' };
  return { base: text.slice(0, text.length - ext.length - 1), extension: ext };
}

function bulkTargetName(name, mode, params, index) {
  const { base, extension } = splitFileName(name);
  let nextBase = base;
  if (mode === 'replace') {
    if (!params.find) return null;
    nextBase = base.split(params.find).join(params.replace);
  } else if (mode === 'prefix') {
    nextBase = params.prefix + base;
  } else if (mode === 'suffix') {
    nextBase = base + params.suffix;
  } else if (mode === 'number') {
    const digits = Math.max(1, Math.min(6, Number(params.digits) || 1));
    const value = (Number(params.start) || 1) + index;
    nextBase = base + ' ' + String(value).padStart(digits, '0');
  }
  const next = (nextBase + (extension ? '.' + extension : '')).trim();
  return next || null;
}

function validBulkName(name) {
  if (!name || name.length > 255) return false;
  if (name === '.' || name === '..') return false;
  if (/[\u0000-\u001f/\\:*?"<>|]/.test(name)) return false;
  if (name.endsWith('.')) return false;
  return true;
}

function openBulkRenameDialog(items) {
  const files = items.filter((item) => item.kind === 'file');
  if (!files.length) return;
  if (files.length > 200) {
    toast('Puedes renombrar como máximo 200 archivos a la vez.', 'error');
    return;
  }
  const modeSelect = el('select', { class: 'input' }, [
    el('option', { attrs: { value: 'replace' }, text: 'Reemplazar texto' }),
    el('option', { attrs: { value: 'prefix' }, text: 'Agregar prefijo' }),
    el('option', { attrs: { value: 'suffix' }, text: 'Agregar sufijo' }),
    el('option', { attrs: { value: 'number' }, text: 'Numerar' })
  ]);
  const fields = el('div', { class: 'form' });
  const preview = el('div', { class: 'rename-preview' });
  const status = el('p', { class: 'muted small', attrs: { role: 'status' } });
  const body = el('div', { class: 'stack' }, [
    el('p', { class: 'muted small', text: `Se renombrarán ${files.length} archivo(s). Las carpetas seleccionadas se omiten.` }),
    el('label', { class: 'field' }, [el('span', { text: 'Acción' }), modeSelect]),
    fields,
    el('p', { class: 'field-label', text: 'Vista previa' }),
    preview,
    status
  ]);
  const selectedKeys = new Set(files.map((item) => itemKey(item)));
  const otherNames = new Set(
    state.files.items
      .filter((item) => !selectedKeys.has(itemKey(item)))
      .map((item) => String(item.name || '').toLowerCase())
  );
  let plan = [];
  let applyButton = null;

  function readParams() {
    const valueOf = (selector) => {
      const node = fields.querySelector(selector);
      return node ? String(node.value || '') : '';
    };
    return {
      find: valueOf('[data-rename="find"]'),
      replace: valueOf('[data-rename="replace"]'),
      prefix: valueOf('[data-rename="prefix"]'),
      suffix: valueOf('[data-rename="suffix"]'),
      start: Number(valueOf('[data-rename="start"]')) || 1,
      digits: Number(valueOf('[data-rename="digits"]')) || 1
    };
  }

  function buildFields() {
    const mode = modeSelect.value;
    fields.replaceChildren();
    if (mode === 'replace') {
      fields.append(
        el('label', { class: 'field' }, [
          el('span', { text: 'Buscar' }),
          el('input', { attrs: { type: 'text', 'data-rename': 'find', placeholder: 'Texto actual', autocomplete: 'off' } })
        ]),
        el('label', { class: 'field' }, [
          el('span', { text: 'Reemplazar con' }),
          el('input', { attrs: { type: 'text', 'data-rename': 'replace', placeholder: 'Texto nuevo', autocomplete: 'off' } })
        ])
      );
    } else if (mode === 'prefix') {
      fields.append(
        el('label', { class: 'field' }, [
          el('span', { text: 'Prefijo' }),
          el('input', { attrs: { type: 'text', 'data-rename': 'prefix', placeholder: 'Ej.: Evento 2026 - ', autocomplete: 'off' } })
        ])
      );
    } else if (mode === 'suffix') {
      fields.append(
        el('label', { class: 'field' }, [
          el('span', { text: 'Sufijo (antes de la extensión)' }),
          el('input', { attrs: { type: 'text', 'data-rename': 'suffix', placeholder: 'Ej.: - final', autocomplete: 'off' } })
        ])
      );
    } else {
      fields.append(
        el('div', { class: 'form-row' }, [
          el('label', { class: 'field' }, [
            el('span', { text: 'Comenzar en' }),
            el('input', { attrs: { type: 'number', min: '1', step: '1', 'data-rename': 'start', value: '1' } })
          ]),
          el('label', { class: 'field' }, [
            el('span', { text: 'Dígitos' }),
            el('input', { attrs: { type: 'number', min: '1', max: '6', step: '1', 'data-rename': 'digits', value: '2' } })
          ])
        ])
      );
    }
    for (const input of fields.querySelectorAll('input')) {
      input.addEventListener('input', refresh);
    }
    refresh();
    const first = fields.querySelector('input');
    if (first) first.focus();
  }

  function refresh() {
    const mode = modeSelect.value;
    const params = readParams();
    const changed = new Map();
    const errors = [];
    const seen = new Set();
    plan = files.map((item, index) => {
      const target = bulkTargetName(item.name, mode, params, index);
      if (!target) {
        errors.push('La regla no genera un nombre válido.');
        return { item, target: '' };
      }
      if (!validBulkName(target)) errors.push(`«${target}» no es un nombre válido.`);
      const lower = target.toLowerCase();
      if (otherNames.has(lower)) errors.push(`«${target}» ya existe en esta carpeta.`);
      if (seen.has(lower)) errors.push(`«${target}» se repetiría en la selección.`);
      seen.add(lower);
      if (target !== item.name) changed.set(itemKey(item), target);
      return { item, target };
    });
    const rows = [];
    for (const entry of plan.slice(0, 80)) {
      const invalid = !validBulkName(entry.target);
      rows.push(
        el('div', { class: `rename-row${invalid ? ' invalid' : ''}` }, [
          el('span', { class: 'rename-old', text: entry.item.name }),
          el('span', { class: 'rename-new', text: entry.target || '—' })
        ])
      );
    }
    if (plan.length > 80) rows.push(el('p', { class: 'rename-note', text: `… y ${plan.length - 80} archivo(s) más.` }));
    preview.replaceChildren(...rows);
    status.textContent = errors.length
      ? errors[0]
      : changed.size
        ? `${changed.size} archivo(s) cambiarán de nombre.`
        : 'Escribe la regla para ver los nombres nuevos.';
    if (applyButton) applyButton.disabled = errors.length > 0 || changed.size === 0;
  }

  const handle = openDialog({
    title: 'Renombrar archivos',
    size: 'lg',
    body,
    actions: [
      { id: 'cancel', label: 'Cancelar', kind: 'ghost' },
      {
        id: 'apply',
        label: 'Renombrar',
        kind: 'primary',
        onClick: async () => {
          const params = readParams();
          const mode = modeSelect.value;
          const changed = [];
          const seen = new Set();
          for (let index = 0; index < files.length; index += 1) {
            const item = files[index];
            const target = bulkTargetName(item.name, mode, params, index);
            if (!target || !validBulkName(target)) {
              status.textContent = 'Hay nombres inválidos en la vista previa.';
              return false;
            }
            const lower = target.toLowerCase();
            if (otherNames.has(lower) || seen.has(lower)) {
              status.textContent = `«${target}» ya existe o se repite.`;
              return false;
            }
            seen.add(lower);
            if (target !== item.name) changed.push({ id: Number(item.id), name: target });
          }
          if (!changed.length) {
            status.textContent = 'No hay cambios que aplicar.';
            return false;
          }
          try {
            const data = await api(EP.bulkRename(), { method: 'POST', json: { items: changed } });
            const updated = new Map((data.files || []).map((file) => [Number(file.id), file]));
            for (const item of state.files.items) {
              const fresh = updated.get(Number(item.id));
              if (fresh) item.name = fresh.name;
            }
            renderFiles();
            clearSelection();
            updateSelectionUI();
            toast(`Se renombraron ${changed.length} archivo(s).`, 'success');
            return true;
          } catch (err) {
            status.textContent = err && err.message ? err.message : 'No se pudo renombrar.';
            if (!(err instanceof ApiError)) handleError(err);
            return false;
          }
        }
      }
    ]
  });
  applyButton = handle.buttons.get('apply') || null;
  modeSelect.addEventListener('change', buildFields);
  buildFields();
  refresh();
}
function isRetryable(err) {
  if (!(err instanceof ApiError)) return false;
  if (err.code === 'ABORTED') return false;
  return err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500;
}

async function withRetry(fn, item) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (item.canceled) throw new ApiError('ABORTED', 'Subida cancelada', 0);
      if (!isRetryable(err) || attempt >= 3) throw err;
      attempt += 1;
      item.retries = attempt;
      scheduleUploadsRender();
      const wait = err.retryAfterSec
        ? Math.min(err.retryAfterSec * 1000, 30000)
        : Math.min(8000, 500 * 2 ** (attempt - 1));
      await sleep(wait);
    }
  }
}

async function cancelUpload(item) {
  item.canceled = true;
  item.status = 'canceled';
  const controller = item.controller;
  if (controller) controller.abort();
  if (item.uploadId) {
    try {
      await api(EP.uploadCancel(item.uploadId), { method: 'DELETE' });
    } catch {
      /* ignoramos errores al cancelar */
    }
    item.uploadId = null;
  }
  scheduleUploadsRender();
}

function retryUpload(item) {
  item.status = 'queued';
  item.error = '';
  item.uploaded = 0;
  item.speed = 0;
  item.retries = 0;
  scheduleUploadsRender();
  runUploads();
}

function removeUpload(item) {
  state.uploads = state.uploads.filter((upload) => upload.key !== item.key);
  if (!state.uploads.length) state.uploadsHidden = false;
  renderUploads();
}

function scheduleFolderRefresh() {
  clearTimeout(folderRefreshTimer);
  folderRefreshTimer = setTimeout(async () => {
    await refreshMeQuiet();
    if (currentSection() === 'files') await openFolder(state.files.folderId);
  }, 450);
}

/* ==================================================================== */
/* Vista de compartidos                                                 */
/* ==================================================================== */

function wireSharesView() {
  $('#btn-shares-refresh').addEventListener('click', () => loadShares());
}

async function loadShares() {
  const container = $('#shares-container');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando enlaces…' })
    ])
  );
  try {
    const data = await api(EP.shares());
    const shares = data && Array.isArray(data.shares) ? data.shares : [];
    state.shareRows = shares;
    container.replaceChildren();
    if (!shares.length) {
      container.append(
        emptyState({
          iconName: 'link',
          title: 'Aún no has compartido archivos',
          message: 'Puedes crear un enlace desde el menú «Compartir» de cualquier archivo.',
          actions: [{ label: 'Ir a mi nube', kind: 'primary', icon: 'folder', onClick: () => (location.hash = '#/files') }]
        })
      );
      return;
    }
    for (const share of shares) {
      container.append(shareRow(share));
    }
  } catch (err) {
    handleError(err, 'No se pudieron cargar los enlaces compartidos.');
    container.replaceChildren(
      emptyState({
        iconName: 'alert-circle',
        title: 'No se pudieron cargar los enlaces',
        message: 'Revisa tu conexión e inténtalo de nuevo.',
        actions: [{ label: 'Reintentar', kind: 'primary', icon: 'refresh', onClick: () => loadShares() }]
      })
    );
  }
}

function shareRow(share) {
  const url = shareUrl(share);
  const copyButton = url
    ? el('button', { class: 'btn btn-ghost btn-sm', attrs: { type: 'button' } }, [
        icon('copy'),
        el('span', { text: 'Copiar' })
      ])
    : null;
  if (copyButton) {
    copyButton.addEventListener('click', async () => {
      const ok = await copyText(url);
      toast(ok ? 'URL copiada al portapapeles.' : 'No se pudo copiar la URL automáticamente.', ok ? 'success' : 'warn');
    });
  }
  const revokeButton = el('button', { class: 'btn btn-danger-ghost btn-sm', attrs: { type: 'button' } }, [
    icon('trash'),
    el('span', { text: 'Revocar' })
  ]);
  revokeButton.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Revocar enlace',
      message: '¿Revocar este enlace? Dejará de funcionar inmediatamente.',
      confirmLabel: 'Revocar',
      danger: true
    });
    if (!ok) return;
    try {
      await api(EP.share(share.id), { method: 'DELETE' });
      toast('Enlace revocado.', 'success');
      await loadShares();
    } catch (err) {
      handleError(err, 'No se pudo revocar el enlace.');
    }
  });
  const title = share.name || share.fileName || 'Enlace compartido';
  const metaParts = [
    share.expiresAt ? `Caduca el ${formatDate(share.expiresAt)}` : 'Sin caducidad',
    share.maxDownloads ? `${share.downloadCount || 0}/${share.maxDownloads} descargas` : 'Sin límite de descargas',
    share.createdAt ? `Creado el ${formatDate(share.createdAt)}` : ''
  ].filter(Boolean);
  const subtitle = url || (share.size ? `Archivo · ${formatBytes(share.size)}` : 'Enlace activo');
  const lines = [el('span', { class: 'muted small break-all', text: subtitle }), el('span', { class: 'muted small', text: metaParts.join(' · ') })];
  if (!url) {
    lines.push(
      el('span', {
        class: 'muted small',
        text: 'Por seguridad la URL no se puede recuperar; si la perdiste, revoca este enlace y crea uno nuevo.'
      })
    );
  }
  return el('div', { class: 'card' }, [
    el('div', { class: 'share-item' }, [
      el('span', { class: 'row-icon kind-folder' }, [icon('link')]),
      el('div', { class: 'share-item-main' }, [el('strong', { class: 'break-all', text: title }), ...lines]),
      el('div', { class: 'btn-row' }, copyButton ? [copyButton, revokeButton] : [revokeButton])
    ])
  ]);
}

/* ==================================================================== */
/* Papelera                                                             */
/* ==================================================================== */

function wireTrashView() {
  $('#btn-trash-refresh').addEventListener('click', () => loadTrash());
  $('#btn-empty-trash').addEventListener('click', emptyTrash);
  const container = $('#trash-container');
  container.addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-trash-action]');
    if (!actionEl) return;
    const kind = actionEl.dataset.kind;
    const id = actionEl.dataset.id;
    const name = actionEl.dataset.name || 'elemento';
    if (actionEl.dataset.trashAction === 'restore') {
      try {
        await api(EP.trashRestore(kind, id), { method: 'POST' });
        toast(`«${name}» restaurado.`, 'success');
        await loadTrash();
        await refreshMeQuiet();
      } catch (err) {
        handleError(err, `No se pudo restaurar «${name}».`);
      }
      return;
    }
    if (actionEl.dataset.trashAction === 'purge') {
      const ok = await confirmDialog({
        title: 'Eliminar definitivamente',
        message: `¿Eliminar «${name}» definitivamente? Esta acción no se puede deshacer.`,
        confirmLabel: 'Eliminar definitivamente',
        danger: true
      });
      if (!ok) return;
      try {
        await api(EP.trashItem(kind, id), { method: 'DELETE' });
        toast('Elemento eliminado definitivamente.', 'success');
        await loadTrash();
        await refreshMeQuiet();
      } catch (err) {
        handleError(err, `No se pudo eliminar «${name}».`);
      }
    }
  });
}

async function loadTrash() {
  const container = $('#trash-container');
  if (!container) return;
  container.replaceChildren(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Cargando papelera…' })
    ])
  );
  try {
    const data = await api(EP.trash());
    const items = data && Array.isArray(data.items) ? data.items : [];
    state.trash = items;
    container.replaceChildren();
    if (!items.length) {
      container.append(
        emptyState({
          iconName: 'trash',
          title: 'La papelera está vacía',
          message: 'Los elementos que elimines aparecerán aquí antes de borrarse definitivamente.'
        })
      );
      return;
    }
    const rows = el('tbody');
    for (const item of items) {
      const visual = item.kind === 'folder' ? { icon: 'folder', kind: 'folder' } : fileVisual(item.name, item.mime);
      rows.append(
        el('tr', {}, [
          el('td', {}, [
            el('div', { class: 'cell-name' }, [
              el('span', { class: `row-icon kind-${visual.kind}` }, [icon(visual.icon)]),
              el('span', { text: item.name || '(sin nombre)' })
            ])
          ]),
          el('td', { class: 'cell-meta' }, [item.deletedAt ? formatDate(item.deletedAt) : '—']),
          el('td', { class: 'cell-meta col-size' }, [item.kind === 'folder' ? '—' : formatBytes(item.size)]),
          el('td', {}, [
            el('div', { class: 'btn-row' }, [
              el('button', {
                class: 'btn btn-ghost btn-sm',
                attrs: {
                  type: 'button',
                  'data-trash-action': 'restore',
                  'data-kind': item.kind,
                  'data-id': item.id,
                  'data-name': item.name || ''
                }
              }, [icon('restore'), el('span', { text: 'Restaurar' })]),
              el('button', {
                class: 'btn btn-danger-ghost btn-sm',
                attrs: {
                  type: 'button',
                  'data-trash-action': 'purge',
                  'data-kind': item.kind,
                  'data-id': item.id,
                  'data-name': item.name || ''
                }
              }, [icon('trash'), el('span', { text: 'Eliminar' })])
            ])
          ])
        ])
      );
    }
    const table = el('table', { class: 'file-table trash-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { attrs: { scope: 'col' }, text: 'Nombre' }),
          el('th', { attrs: { scope: 'col' }, text: 'Eliminado' }),
          el('th', { class: 'col-size', attrs: { scope: 'col' }, text: 'Tamaño' }),
          el('th', { attrs: { scope: 'col' } }, [el('span', { class: 'sr-only', text: 'Acciones' })])
        ])
      ]),
      rows
    ]);
    container.append(el('div', { class: 'table-wrap' }, [table]));
  } catch (err) {
    handleError(err, 'No se pudo cargar la papelera.');
    container.replaceChildren(
      emptyState({
        iconName: 'alert-circle',
        title: 'No se pudo cargar la papelera',
        message: 'Revisa tu conexión e inténtalo de nuevo.',
        actions: [{ label: 'Reintentar', kind: 'primary', icon: 'refresh', onClick: () => loadTrash() }]
      })
    );
  }
}

async function emptyTrash() {
  const ok = await confirmDialog({
    title: 'Vaciar papelera',
    message: 'Vas a eliminar definitivamente todos los elementos de la papelera. Esta acción no se puede deshacer.',
    requireText: 'VACIAR',
    confirmLabel: 'Vaciar papelera',
    danger: true
  });
  if (!ok) return;
  try {
    await api(EP.trashEmpty(), { method: 'POST' });
    toast('Papelera vaciada.', 'success');
    await loadTrash();
    await refreshMeQuiet();
  } catch (err) {
    handleError(err, 'No se pudo vaciar la papelera.');
  }
}

/* ==================================================================== */
/* Búsqueda                                                             */
/* ==================================================================== */

async function runSearch(query) {
  const container = $('#search-container');
  const title = $('#search-title');
  if (!container) return;
  state.searchQuery = query;
  if (title) title.textContent = query ? `Resultados para «${query}»` : 'Buscar';
  container.replaceChildren();
  if (!query) {
    container.append(
      emptyState({
        iconName: 'search',
        title: 'Busca en tu nube',
        message: 'Escribe un nombre o parte del nombre en la barra superior y pulsa Buscar.'
      })
    );
    return;
  }
  container.append(
    el('div', { class: 'loading-row' }, [
      el('span', { class: 'spinner spinner-sm', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: 'Buscando…' })
    ])
  );
  try {
    const data = await api(EP.search(query));
    const items = data && Array.isArray(data.items) ? data.items : [];
    container.replaceChildren();
    if (!items.length) {
      container.append(
        emptyState({
          iconName: 'search',
          title: 'Sin resultados',
          message: `No encontramos elementos que coincidan con «${query}».`
        })
      );
      return;
    }
    const rows = el('tbody');
    for (const item of items) {
      const visual = item.kind === 'folder' ? { icon: 'folder', kind: 'folder' } : fileVisual(item.name, item.mime);
      const nameButton = el('button', {
        class: 'name-btn',
        attrs: { type: 'button', title: item.name }
      }, [el('span', { class: 'name-label', text: item.name })]);
      nameButton.addEventListener('click', () => {
        if (item.kind === 'folder') location.hash = `#/files/${item.id}`;
        else openPreviewDialog(item);
      });
      rows.append(
        el('tr', {}, [
          el('td', {}, [
            el('div', { class: 'cell-name' }, [
              el('span', { class: `row-icon kind-${visual.kind}` }, [icon(visual.icon)]),
              nameButton
            ])
          ]),
          el('td', { class: 'cell-meta' }, [item.kind === 'folder' ? 'Carpeta' : 'Archivo']),
          el('td', { class: 'cell-meta col-size' }, [item.kind === 'folder' ? '—' : formatBytes(item.size)]),
          el('td', { class: 'cell-meta col-date' }, [formatDate(item.updatedAt)])
        ])
      );
    }
    container.append(
      el('div', { class: 'table-wrap' }, [
        el('table', { class: 'file-table plain-table' }, [
          el('thead', {}, [
            el('tr', {}, [
              el('th', { attrs: { scope: 'col' }, text: 'Nombre' }),
              el('th', { attrs: { scope: 'col' }, text: 'Tipo' }),
              el('th', { class: 'col-size', attrs: { scope: 'col' }, text: 'Tamaño' }),
              el('th', { class: 'col-date', attrs: { scope: 'col' }, text: 'Modificado' })
            ])
          ]),
          rows
        ])
      ])
    );
  } catch (err) {
    handleError(err, 'No se pudo realizar la búsqueda.');
    container.replaceChildren(
      emptyState({
        iconName: 'alert-circle',
        title: 'No se pudo buscar',
        message: 'Revisa tu conexión e inténtalo de nuevo.',
        actions: [{ label: 'Reintentar', kind: 'primary', icon: 'refresh', onClick: () => runSearch(query) }]
      })
    );
  }
}
