const $ = (id) => document.getElementById(id);
const call = (name, params) => tiny.api.call(name, params);
// Everything that goes into innerHTML is escaped: item text comes from other machines.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { items: [], settings: {}, hasKey: false, phrase: { set: false, id: null }, lastSync: null, syncing: false };
const ready = () => state.hasKey && state.phrase.set;
const imageCache = new Map(); // hash -> data URL
let arrived = new Set();

// ---------- helpers ----------
function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function machineColor(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 48%)`;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}

function bytesToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- rendering ----------
function renderSync() {
  const dot = $('syncDot'), text = $('syncText');
  dot.className = 'dot';
  const s = state.lastSync;
  if (state.syncing) {
    dot.classList.add('run');
    text.textContent = state.syncMessage || 'Syncing…';
  } else if (!ready()) {
    text.textContent = 'Sync is off';
  } else if (!s) {
    text.textContent = 'Not synced yet · sync now';
  } else if (!s.ok) {
    dot.classList.add('bad');
    text.textContent = s.error;
  } else {
    dot.classList.add('ok');
    const moved = [];
    if (s.pulled) moved.push(`${s.pulled} in`);
    if (s.pushed) moved.push(`${s.pushed} out`);
    text.textContent = `Synced ${ago(s.at)}${moved.length ? ` · ${moved.join(', ')}` : ''}`;
  }
  $('syncPill').title = s?.ok ? `Last sync took ${(s.ms / 1000).toFixed(1)}s. Click to sync now.` : 'Sync now';
  $('setup').hidden = ready();
  $('setupMsg').textContent = !state.hasKey && !state.phrase.set
    ? 'Add your Luxor API key and a recovery phrase, and everything here will cross to your other desktops, encrypted.'
    : !state.hasKey ? 'Add your Luxor API key to start syncing.' : 'Add a recovery phrase to start syncing. It encrypts everything Ferry keeps in the cloud.';
  $('machine').textContent = state.settings.machine ? `on ${state.settings.machine}` : '';
}

function cardHTML(item) {
  const from = item.editedBy && item.editedBy !== item.from ? `${item.from} → ${item.editedBy}` : item.from;
  const when = ago(item.editedAt ?? item.createdAt);
  let body;
  if (item.kind === 'image') {
    const src = imageCache.get(item.blob);
    body = src
      ? `<img src="${esc(src)}" alt="${esc(item.name || 'image')}">`
      : `<div class="pending" data-hash="${esc(item.blob)}">Image arrives with the next sync</div>`;
  } else {
    body = `<div class="body" title="Double-click to edit">${esc(item.text)}</div>`;
  }
  return `
    <article class="card${arrived.has(item.id) ? ' arrived' : ''}" data-id="${esc(item.id)}" data-kind="${esc(item.kind)}">
      ${body}
      <footer>
        <span class="from"><i style="background:${machineColor(item.editedBy || item.from)}"></i>${esc(from || 'unknown')}</span>
        <span class="when">${esc(when)}</span>
        <button class="mini copy" title="Copy">Copy</button>
        <button class="mini del" title="Delete everywhere">Delete</button>
      </footer>
    </article>`;
}

function renderBoard() {
  $('board').innerHTML = state.items.map(cardHTML).join('');
  $('empty').hidden = state.items.length > 0;
  loadImages();
}

async function loadImages() {
  for (const item of state.items) {
    if (item.kind !== 'image' || imageCache.has(item.blob)) continue;
    const src = await call('image', { hash: item.blob, mime: item.mime });
    if (!src) continue;
    imageCache.set(item.blob, src);
    const slot = document.querySelector(`.pending[data-hash="${item.blob}"]`);
    if (slot) {
      const img = new Image();
      img.src = src;
      img.alt = item.name || 'image';
      slot.replaceWith(img);
    }
  }
}

// ---------- sync triggers ----------
let syncDebounce;
function syncSoon() {
  if (!ready()) return;
  clearTimeout(syncDebounce);
  syncDebounce = setTimeout(() => sync('change'), 4000);
}
let lastAuto = 0;
function syncIfStale(reason) {
  if (!ready() || state.syncing) return;
  if (Date.now() - lastAuto < 30_000) return;
  lastAuto = Date.now();
  sync(reason);
}
async function sync(reason) {
  clearTimeout(syncDebounce);
  lastAuto = Date.now();
  await call('sync', { reason });
}

tiny.api.on('sync', (e) => {
  state.syncing = e.state === 'running';
  state.syncMessage = e.message;
  if (e.state !== 'running') {
    state.lastSync = e;
    if (e.state === 'error' && (e.wrongPhrase || (e.reason !== 'focus' && !e.needsKey && !e.needsPhrase))) toast(`Sync failed: ${e.error}`);
  }
  renderSync();
});

tiny.api.on('items', (e) => {
  state.items = e.items;
  arrived = new Set(e.arrived ?? []);
  renderBoard();
  if (e.arrived?.length) setTimeout(() => { arrived = new Set(); }, 2500);
  if (!e.arrived) syncSoon();
});

window.addEventListener('focus', () => syncIfStale('focus'));
setInterval(() => { if (document.hasFocus()) syncIfStale('interval'); }, 120_000);
setInterval(() => { renderSync(); document.querySelectorAll('.card').forEach((el) => {
  const item = state.items.find((i) => i.id === el.dataset.id);
  if (item) el.querySelector('.when').textContent = ago(item.editedAt ?? item.createdAt);
}); }, 15_000);

// ---------- adding ----------
const text = $('text');
function autosize() { text.style.height = 'auto'; text.style.height = `${text.scrollHeight}px`; }
text.addEventListener('input', autosize);

async function addText() {
  const value = text.value;
  if (!value.trim()) return;
  try {
    await call('addText', { text: value });
    text.value = '';
    autosize();
  } catch (msg) { toast(String(msg)); }
}
$('add').addEventListener('click', addText);
text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); addText(); }
});

async function addImages(files) {
  for (const f of files) {
    if (!f.type.startsWith('image/')) { toast(`${f.name || 'That file'} is not an image.`); continue; }
    if (f.size > 15 * 1024 * 1024) { toast(`${f.name || 'That image'} is over 15 MB.`); continue; }
    try {
      await call('addImage', { b64: bytesToB64(await f.arrayBuffer()), mime: f.type, name: f.name });
    } catch (msg) { toast(String(msg)); }
  }
}
$('file').addEventListener('change', (e) => { addImages([...e.target.files]); e.target.value = ''; });

document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items ?? [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile());
  if (files.length) { e.preventDefault(); addImages(files); }
});

let dragDepth = 0;
document.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('drop').hidden = false; } });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  addImages([...e.dataTransfer.files]);
});

// ---------- card actions ----------
$('board').addEventListener('click', async (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const item = state.items.find((i) => i.id === card.dataset.id);
  if (!item) return;
  if (e.target.matches('.del')) {
    await call('remove', { id: item.id });
  } else if (e.target.matches('.copy')) {
    try {
      if (item.kind === 'image') {
        const src = imageCache.get(item.blob);
        if (!src) return toast('That image has not arrived yet.');
        await tiny.clipboard.write({ image: src });
      } else {
        await tiny.clipboard.write({ text: item.text });
      }
      toast('Copied');
    } catch { toast('Could not copy.'); }
  }
});

$('board').addEventListener('dblclick', (e) => {
  const body = e.target.closest('.body');
  if (!body || body.isContentEditable) return;
  const id = body.closest('.card').dataset.id;
  body.contentEditable = 'true';
  body.focus();
  document.getSelection().selectAllChildren(body);
  const finish = async (save) => {
    body.removeEventListener('blur', onBlur);
    body.removeEventListener('keydown', onKey);
    body.contentEditable = 'false';
    const item = state.items.find((i) => i.id === id);
    if (save && body.innerText.trim() && body.innerText !== item?.text) {
      try { await call('editText', { id, text: body.innerText.replace(/\n$/, '') }); } catch (msg) { toast(String(msg)); renderBoard(); }
    } else {
      renderBoard();
    }
  };
  const onBlur = () => finish(true);
  const onKey = (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); body.blur(); }
  };
  body.addEventListener('blur', onBlur);
  body.addEventListener('keydown', onKey);
});

// ---------- settings ----------
function renderKeyState() {
  $('keyState').textContent = state.hasKey ? 'A key is saved in your keychain.' : 'No key saved. Sync is off until you add one.';
  $('clearKey').hidden = !state.hasKey;
  $('sKey').placeholder = state.hasKey ? 'Paste a new key to replace it' : 'lx_…';
}

async function openSettings() {
  $('sMachine').value = state.settings.machine ?? '';
  $('sSpace').value = state.settings.space ?? 'default';
  $('sVolume').textContent = state.volume ?? '';
  $('sKey').value = '';
  renderKeyState();
  renderPhrase();
  $('settings').showModal();
}
$('settingsBtn').addEventListener('click', openSettings);
$('setupBtn').addEventListener('click', openSettings);

$('saveKey').addEventListener('click', async () => {
  try {
    await call('saveKey', { key: $('sKey').value });
    $('sKey').value = '';
    state.hasKey = true;
    renderKeyState();
    renderSync();
    toast('Key saved to your keychain');
    if (ready()) sync('key');
  } catch (msg) { toast(String(msg)); }
});

$('clearKey').addEventListener('click', async () => {
  await call('clearKey');
  state.hasKey = false;
  renderKeyState();
  renderSync();
});

$('settingsForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  const spaceBefore = state.settings.space;
  const r = await call('saveSettings', { machine: $('sMachine').value, space: $('sSpace').value });
  state.settings = r.settings;
  state.volume = r.volume;
  renderSync();
  if (state.hasKey && r.settings.space !== spaceBefore) sync('space');
});

// ---------- recovery phrase ----------
function showWords(ol, phrase) {
  ol.innerHTML = phrase.split(' ').map((w) => `<li>${esc(w)}</li>`).join('');
  ol.hidden = false;
}

function renderPhrase(mode) {
  const set = state.phrase.set;
  $('phraseNone').hidden = set || !!mode;
  $('phraseNew').hidden = mode !== 'new';
  $('phraseEnter').hidden = mode !== 'enter';
  $('phraseSet').hidden = !set || !!mode;
  $('phraseId').textContent = state.phrase.id ?? '';
  $('phraseShown').hidden = true;
  $('phraseShow').textContent = 'Show phrase';
  $('phraseErr').textContent = '';
}

let pendingPhrase = null;
$('phraseCreate').addEventListener('click', async () => {
  pendingPhrase = await call('newPhrase');
  showWords($('phraseWords'), pendingPhrase);
  $('phraseConfirm').checked = false;
  $('phraseSaveNew').disabled = true;
  renderPhrase('new');
});
$('phraseConfirm').addEventListener('change', (e) => { $('phraseSaveNew').disabled = !e.target.checked; });
$('phraseEnterBtn').addEventListener('click', () => { $('phraseInput').value = ''; renderPhrase('enter'); $('phraseInput').focus(); });
document.querySelectorAll('.phraseCancel').forEach((b) => b.addEventListener('click', () => { pendingPhrase = null; renderPhrase(); }));

async function usePhrase(phrase) {
  state.phrase = await call('savePhrase', { phrase });
  pendingPhrase = null;
  $('phraseWords').innerHTML = '';
  renderPhrase();
  renderSync();
  toast('Recovery phrase saved to your keychain');
  if (ready()) sync('phrase');
}
$('phraseSaveNew').addEventListener('click', () => usePhrase(pendingPhrase).catch((msg) => toast(String(msg))));
$('phraseSaveEntered').addEventListener('click', async () => {
  try { await usePhrase($('phraseInput').value); } catch (msg) { $('phraseErr').textContent = String(msg); }
});

let hideTimer;
$('phraseShow').addEventListener('click', async () => {
  const ol = $('phraseShown');
  if (!ol.hidden) { ol.hidden = true; $('phraseShow').textContent = 'Show phrase'; return; }
  try {
    const { phrase } = await call('showPhrase');
    showWords(ol, phrase);
    $('phraseShow').textContent = 'Hide phrase';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { ol.innerHTML = ''; ol.hidden = true; $('phraseShow').textContent = 'Show phrase'; }, 60_000);
  } catch (msg) { toast(String(msg)); }
});
$('phraseForget').addEventListener('click', async () => {
  const sure = await tiny.dialog.confirm('Forget the recovery phrase on this desktop?', {
    detail: 'Sync stops here until you enter it again. Without it, nothing in the cloud can be read, so make sure it is written down.',
    ok: 'Forget it', cancel: 'Keep it',
  });
  if (!sure) return;
  state.phrase = await call('forgetPhrase');
  renderPhrase();
  renderSync();
});
$('settings').addEventListener('close', () => { $('phraseShown').innerHTML = ''; $('phraseWords').innerHTML = ''; pendingPhrase = null; });

// ---------- start ----------
async function start() {
  Object.assign(state, await call('state'));
  renderSync();
  renderBoard();
  text.focus();
  syncIfStale('start');
}
start();
