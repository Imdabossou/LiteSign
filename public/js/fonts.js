import { api, escapeHtml, toast, requireLogin, bindLogout } from './common.js';

const $ = id => document.getElementById(id);
const MODES = {
  off: 'Off',
  gaps: 'Only for missing characters',
  preferred: 'Use before other fonts'
};
const url = id => `/api/fonts/${encodeURIComponent(id)}`;

function render({ added, builtIn }) {
  $('addedList').innerHTML = added.length ? added.map(f => `
    <div class="font-row">
      <div class="font-info">
        <strong>${escapeHtml(f.name)}</strong>
        <div class="hint">${f.available ? `${f.characters.toLocaleString()} characters · ${f.size < 1048576 ? `${Math.ceil(f.size / 1024)} KB` : `${(f.size / 1048576).toFixed(1)} MB`}` : 'The file is missing from the server, so this font isn\'t used. Delete it and add it again.'}</div>
      </div>
      <select data-mode="${escapeHtml(f.id)}" aria-label="How to use ${escapeHtml(f.name)}">
        ${Object.entries(MODES).map(([mode, label]) => `<option value="${mode}" ${mode === f.mode ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
      <button class="btn ghost-danger small-btn" data-delete="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Delete</button>
    </div>`).join('') : '<div class="empty">You haven\'t added any fonts.</div>';
  $('builtInList').innerHTML = builtIn.map(f => `
    <label class="font-row">
      <input type="checkbox" data-builtin="${escapeHtml(f.id)}" ${f.on ? 'checked' : ''} />
      <span class="font-info">${escapeHtml(f.name)}${f.id === 'Unifont' ? '<span class="hint"> For characters no other font has. If it\'s off, they print as “?”.</span>' : ''}</span>
    </label>`).join('');
}

async function load() {
  try {
    render(await api('GET', '/api/fonts'));
  } catch (e) {
    $('addedList').innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`;
  }
}

async function change(id, setting) {
  try {
    await api('PATCH', url(id), setting);
    toast('Saved');
  } catch (ex) {
    toast(ex.message, 'error');
    load(); // show what is really set
  }
}
$('addedList').addEventListener('change', e => change(e.target.dataset.mode, { mode: e.target.value }));
$('builtInList').addEventListener('change', e => change(e.target.dataset.builtin, { on: e.target.checked }));

$('addedList').addEventListener('click', async e => {
  const btn = e.target.closest('[data-delete]');
  if (!btn || !confirm(`Delete the font "${btn.dataset.name}"? Documents that are already completed keep it.`)) return;
  try {
    await api('DELETE', url(btn.dataset.delete));
    toast('Font deleted');
  } catch (ex) { toast(ex.message, 'error'); }
  load();
});

// Add a font as soon as it's chosen or dropped.
const fileInput = $('file');
const dropzone = $('dropzone');
const dropText = $('dropText').innerHTML;
async function add() {
  const file = fileInput.files[0];
  if (!file || fileInput.disabled) return;
  const fd = new FormData();
  fd.append('file', file);
  $('fontErr').textContent = '';
  $('dropText').textContent = `Adding ${file.name}…`;
  fileInput.disabled = true;
  try {
    await api('POST', '/api/fonts', fd);
    toast('Font added. Choose how to use it.');
    await load();
  } catch (ex) { $('fontErr').textContent = ex.message; }
  fileInput.disabled = false;
  fileInput.value = '';
  $('dropText').innerHTML = dropText;
}
fileInput.addEventListener('change', add);
['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, () => dropzone.classList.remove('drag')));
dropzone.addEventListener('drop', e => {
  e.preventDefault();
  if (e.dataTransfer.files.length && !fileInput.disabled) { fileInput.files = e.dataTransfer.files; add(); }
});

bindLogout();
requireLogin().then(load);
