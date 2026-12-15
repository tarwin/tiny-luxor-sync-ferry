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
    text.textContent = `Synced ${ago(s.at)}`;
  }
  const moved = s?.ok ? [s.pulled && `${s.pulled} in`, s.pushed && `${s.pushed} out`].filter(Boolean).join(', ') : '';
  $('syncPill').title = s?.ok ? `Last sync took ${(s.ms / 1000).toFixed(1)}s${moved ? ` (${moved})` : ''}. Click to sync now.` : (s?.error || 'Sync now');
  $('setup').hidden = ready();
  $('setupMsg').textContent = !state.hasKey && !state.phrase.set
    ? 'Add your Luxor API key and a recovery phrase, and everything here will cross to your other desktops, encrypted.'
    : !state.hasKey ? 'Add your Luxor API key to start syncing.' : 'Add a recovery phrase to start syncing. It encrypts everything Ferry keeps in the cloud.';
  $('machine').textContent = state.settings.machine ? `on ${state.settings.machine}` : '';
}

// Each card keeps the same slight tilt on every render, so nothing jumps when the board redraws.
function tiltOf(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 33 + c.charCodeAt(0)) >>> 0;
  return ((h % 9) - 4) * 0.35;
}

// ---------- search ----------
const search = $('search');
const query = () => search.value.trim().toLowerCase();
function matches(item, q) {
  if (!q) return true;
  return [item.text, item.name, item.from, item.editedBy].some((f) => f && String(f).toLowerCase().includes(q));
}
// Escape the text and wrap each match in <mark>.
function highlight(text, q) {
  const s = String(text ?? '');
  if (!q) return esc(s);
  const lower = s.toLowerCase();
  let out = '', at = 0, i;
  while ((i = lower.indexOf(q, at)) !== -1) {
    out += esc(s.slice(at, i)) + `<mark>${esc(s.slice(i, i + q.length))}</mark>`;
    at = i + q.length;
  }
  return out + esc(s.slice(at));
}

function cardHTML(item, index, q) {
  const from = item.editedBy && item.editedBy !== item.from ? `${item.from} → ${item.editedBy}` : item.from;
  const when = ago(item.editedAt ?? item.createdAt);
  let body;
  if (item.kind === 'image') {
    const src = imageCache.get(item.blob);
    body = src
      ? `<img src="${esc(src)}" alt="${esc(item.name || 'image')}" draggable="false">`
      : `<div class="pending" data-hash="${esc(item.blob)}">Image arrives with the next sync</div>`;
  } else {
    body = `<div class="body" title="Click to edit">${highlight(item.text, q)}</div>`;
  }
  return `
    <article class="card${arrived.has(item.id) ? ' arrived' : ''}" data-id="${esc(item.id)}" data-kind="${esc(item.kind)}" style="--tilt:${tiltOf(item.id)}deg;--i:${Math.min(index, 20)}">
      ${body}
      <footer>
        <span class="from"><i style="background:${machineColor(item.editedBy || item.from)}"></i><b>${highlight(from || 'unknown', q)}</b></span>
        <span class="when">${esc(when)}</span>
        <span class="tools">
          <button class="mini copy" title="Copy">Copy</button>
          <button class="mini del" title="Delete everywhere">Delete</button>
        </span>
      </footer>
    </article>`;
}

let dealt = false;
let renderLater = false;
function renderBoard() {
  // Redrawing now would throw away an edit or a drag in progress: do it when that ends.
  if (editing || drag?.started) { renderLater = true; return; }
  renderLater = false;
  const q = query();
  const shown = state.items.filter((i) => matches(i, q));
  const board = $('board');
  board.innerHTML = shown.map((item, n) => cardHTML(item, n, q)).join('');
  board.querySelectorAll('.card').forEach((card) => { fitCard(card); masonry.observe(card); });
  // Deal the cards onto the desk once, on the first load with something to show.
  if (!dealt && shown.length) { dealt = true; board.classList.add('dealt'); setTimeout(() => board.classList.remove('dealt'), 1400); }
  $('empty').hidden = state.items.length > 0;
  const results = $('results');
  results.hidden = !q || !state.items.length;
  results.innerHTML = shown.length
    ? `${shown.length} of ${state.items.length} match <b>“${esc(search.value.trim())}”</b>`
    : `Nothing matches <b>“${esc(search.value.trim())}”</b>. Press Esc to clear.`;
  loadImages();
}

// Masonry: each card spans enough 2px grid rows for its height plus the gap below it.
// The observer re-fits a card when its height changes: an image arrives, a note is edited, the window resizes.
function fitCard(card) {
  const board = $('board');
  const row = parseFloat(getComputedStyle(board).getPropertyValue('--row')) || 2;
  const gap = parseFloat(getComputedStyle(board).getPropertyValue('--gap')) || 28;
  card.style.gridRowEnd = `span ${Math.ceil((card.offsetHeight + gap) / row)}`;
}
// Re-fit just after the callback, not inside it, so the observer doesn't trip its own loop warning. (A timer, not
// requestAnimationFrame: frames pause while the window is hidden, and the cards would overlap until it showed again.)
const masonry = new ResizeObserver((entries) => setTimeout(() => entries.forEach((e) => e.target.isConnected && fitCard(e.target))));

search.addEventListener('input', () => {
  search.closest('.search').classList.toggle('filled', !!search.value);
  renderBoard();
});
search.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); search.value = ''; search.dispatchEvent(new Event('input')); search.blur(); }
});
const isMac = tiny.system.isMacOS();
$('searchKey').textContent = isMac ? '⌘K' : 'Ctrl K';
document.addEventListener('keydown', (e) => {
  if ((isMac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); search.focus(); search.select(); }
});

// ---------- theme: Auto → Light → Dark ----------
const THEMES = ['auto', 'light', 'dark'];
function renderThemeBtn() {
  const pick = document.documentElement.dataset.themePick || 'auto';
  $('themeBtn').title = `Theme: ${pick[0].toUpperCase()}${pick.slice(1)}${pick === 'auto' ? ' (follows your system)' : ''}. Click to change.`;
}
$('themeBtn').addEventListener('click', () => {
  const pick = document.documentElement.dataset.themePick || 'auto';
  localStorage.setItem('ferry-theme', THEMES[(THEMES.indexOf(pick) + 1) % THEMES.length]);
  const root = document.documentElement;
  root.classList.add('theme-fade');
  window.ferryTheme();
  renderThemeBtn();
  setTimeout(() => root.classList.remove('theme-fade'), 400);
});
renderThemeBtn();

// ---------- window chrome ----------
// macOS: no title bar (tinyjs.json "frame": false), so the top bar leaves room for the traffic lights, except in
// full screen. Their position is set here rather than in tinyjs.json: there, windowControlsPos blanks the page in dev.
if (isMac) {
  const bar = $('topbar');
  tiny.win.getState().then((s) => {
    if (s?.chrome?.frame !== false) return;
    tiny.win.setChrome({ windowControlsPos: { x: 18, y: 19 } });
    bar.classList.toggle('lights', !s.fullscreen);
    tiny.win.onState((e) => { if (typeof e.fullscreen === 'boolean') bar.classList.toggle('lights', !e.fullscreen); });
  }).catch(() => {});
}
// A double-click on the bar zooms the window; stop the browser selecting text underneath first.
window.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.detail < 2 || !(e.target instanceof Element)) return;
  if (!e.target.closest('[data-tiny-drag]') || e.target.closest('button, a, input, textarea, label, [data-tiny-nodrag]')) return;
  e.preventDefault();
});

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
      img.draggable = false;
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

// ---------- editing: click a note to edit it in place ----------
let editing = null; // id of the note being edited

function startEdit(body, x, y) {
  const card = body.closest('.card');
  const id = card.dataset.id;
  const item = state.items.find((i) => i.id === id);
  if (!item || editing) return;
  editing = id;
  card.classList.add('editing');
  body.textContent = item.text; // plain text, without search highlights
  try { body.contentEditable = 'plaintext-only'; } catch { body.contentEditable = 'true'; }
  body.focus();
  // Caret where you clicked, nothing selected.
  const sel = getSelection();
  const at = document.caretRangeFromPoint?.(x, y);
  sel.removeAllRanges();
  if (at && body.contains(at.startContainer)) sel.addRange(at);
  else { const r = document.createRange(); r.selectNodeContents(body); r.collapse(false); sel.addRange(r); }

  const finish = async (save) => {
    body.removeEventListener('blur', onBlur);
    body.removeEventListener('keydown', onKey);
    body.contentEditable = 'false';
    card.classList.remove('editing');
    editing = null;
    const value = body.innerText.replace(/\n$/, '');
    if (save && value.trim() && value !== item.text) {
      try { await call('editText', { id, text: value }); } catch (msg) { toast(String(msg)); renderBoard(); }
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
}

// ---------- dragging cards to reorder ----------
// Pointer events, not HTML drag and drop: nothing leaves the window, so an image can't drop back in as a copy.
// A press that doesn't move is a click (on a note's text, that starts an edit).
let drag = null;
const DRAG_START = 5; // px of movement before a press becomes a drag

// Animate cards from where they were to where they are now (FLIP), using `translate` so each card's tilt stays.
function glide(before) {
  for (const el of $('board').querySelectorAll('.card')) {
    const was = before.get(el);
    if (!was || el === drag?.card) continue;
    const now = el.getBoundingClientRect();
    const dx = was.left - now.left, dy = was.top - now.top;
    if (dx || dy) el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.3,1)' });
  }
}
const rects = () => new Map([...$('board').querySelectorAll('.card')].map((el) => [el, el.getBoundingClientRect()]));

function beginDrag(e) {
  const { card } = drag;
  const r = card.getBoundingClientRect();
  drag.started = true;
  drag.dx = e.clientX - r.left;
  drag.dy = e.clientY - r.top;
  drag.above = card.previousElementSibling?.dataset.id ?? null;
  const ghost = card.cloneNode(true);
  ghost.classList.add('ghost');
  ghost.classList.remove('arrived');
  ghost.style.width = `${r.width}px`;
  ghost.style.left = `${r.left}px`;
  ghost.style.top = `${r.top}px`;
  document.body.append(ghost);
  drag.ghost = ghost;
  card.classList.add('placeholder');
  document.body.classList.add('dragging');
  getSelection().removeAllRanges();
}

function moveDrag(e) {
  const { card, ghost } = drag;
  ghost.style.left = `${e.clientX - drag.dx}px`;
  ghost.style.top = `${e.clientY - drag.dy}px`;
  // Near the top or bottom edge, scroll the desk.
  const edge = 70;
  if (e.clientY < edge + 52) window.scrollBy(0, -12);
  else if (e.clientY > innerHeight - edge) window.scrollBy(0, 12);
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.board .card');
  if (!over || over === card) return;
  const cards = [...$('board').children];
  const before = rects();
  if (cards.indexOf(card) < cards.indexOf(over)) over.after(card); else over.before(card);
  glide(before);
}

async function endDrag(cancel) {
  const { card, ghost, id, above: startAbove } = drag;
  const r = card.getBoundingClientRect();
  // Settle the ghost into the gap, then swap it for the real card.
  // (Capped by a timer: animations never finish while the window is hidden.)
  const settle = ghost.animate([{ left: ghost.style.left, top: ghost.style.top }, { left: `${r.left}px`, top: `${r.top}px` }],
    { duration: 160, easing: 'ease-out', fill: 'forwards' }).finished.catch(() => {});
  await Promise.race([settle, new Promise((done) => setTimeout(done, 200))]);
  ghost.remove();
  card.classList.remove('placeholder');
  document.body.classList.remove('dragging');
  const above = card.previousElementSibling?.dataset.id ?? null;
  const below = card.nextElementSibling?.dataset.id ?? null;
  drag = null;
  if (cancel || above === startAbove) { renderBoard(); return; } // cancelled or dropped where it started
  // Match the new order locally, then save it; the backend picks a position between the neighbours.
  const order = [...$('board').children].map((el) => el.dataset.id);
  state.items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  try { await call('move', { id, above, below }); } catch (msg) { toast(String(msg)); }
  if (renderLater) renderBoard();
}

$('board').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || drag || editing) return;
  const card = e.target.closest('.card');
  if (!card || e.target.closest('button')) return;
  drag = { card, id: card.dataset.id, x0: e.clientX, y0: e.clientY, started: false, target: e.target };
  e.preventDefault(); // no text selection while deciding between a click and a drag
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (!drag.started) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_START) return;
    if (query()) { drag = null; toast('Clear the search to reorder.'); return; }
    beginDrag(e);
  }
  moveDrag(e);
});
window.addEventListener('pointerup', (e) => {
  if (!drag) return;
  if (drag.started) { endDrag(false); return; }
  const body = drag.target.closest?.('.body');
  drag = null;
  if (body) startEdit(body, e.clientX, e.clientY);
});
window.addEventListener('pointercancel', () => { if (drag?.started) endDrag(true); else drag = null; });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drag?.started) { e.preventDefault(); endDrag(true); } });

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
