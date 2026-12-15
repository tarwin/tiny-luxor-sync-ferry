// Ferry backend: notes and images in a local SQLite file, synced between desktops through a
// Luxor Sandbox with a storage volume. The Luxor key lives in the OS keychain, never in a file.
import { Database } from 'tjs:sqlite';
import { Replica } from './sync/core.js';
import { syncOnce, volumeName, WrongPhraseError } from './sync/engine.js';
import { newPhrase, checkPhrase, deriveKeys } from './sync/crypt.js';
import { toB64, fromB64 } from './sync/luxor.js';

const SECRET = 'luxor-api-key';
const PHRASE = 'recovery-phrase';
const MAX_TEXT = 20_000;
const MAX_IMAGE = 15 * 1024 * 1024;

let app, replica, blobDir;
let syncing = null;
let lastSync = null;
let keys = null; // derived from the recovery phrase; kept in memory only

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));
const exists = async (p) => { try { await tjs.stat(p); return true; } catch { return false; } };
const isHash = (h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);

const defaultMachine = () => String(tjs.hostName || 'This Mac').replace(/\.(local|lan|home|localdomain)$/i, '');
const settings = () => ({
  machine: replica.meta('setting:machine') || defaultMachine(),
  space: replica.meta('setting:space') || 'default',
});

// Image files, named by their SHA-256, so the same image is stored and sent once.
const blobs = {
  has: (h) => exists(`${blobDir}/${h}`),
  read: (h) => tjs.readFile(`${blobDir}/${h}`),
  async write(h, bytes) {
    if (await sha256(bytes) !== h) throw new Error(`image ${h.slice(0, 8)} arrived damaged`);
    await tjs.writeFile(`${blobDir}/${h}`, bytes);
  },
  referenced: () => new Set(replica.list().map((i) => i.value?.blob).filter(isHash)),
};

// Board order, top first. An item's place is its `pos` once it has been dragged, else when it was made, so
// new items land on top. A move rewrites only the moved item, and its new `pos` syncs like any other change.
const place = (v) => v?.pos ?? v?.createdAt ?? 0;

function items() {
  return replica.list()
    .map(({ id, value, site }) => ({ id, ...value, mine: site === replica.siteId }))
    .sort((a, b) => place(b) - place(a));
}

async function hasKey() {
  try { return !!(await app.secrets.get(SECRET)); } catch { return false; }
}

function changed(extra = {}) {
  app.push('items', { items: items(), ...extra });
}

async function runSync(reason) {
  if (syncing) return syncing;
  syncing = (async () => {
    let key;
    try { key = await app.secrets.get(SECRET); } catch (e) { key = null; }
    if (!key) {
      lastSync = { ok: false, error: 'Add your Luxor API key in Settings to start syncing.', needsKey: true, at: Date.now() };
      app.push('sync', { state: 'error', ...lastSync });
      return lastSync;
    }
    if (!keys) {
      lastSync = { ok: false, error: 'Set up your recovery phrase in Settings to start syncing.', needsPhrase: true, at: Date.now() };
      app.push('sync', { state: 'error', ...lastSync });
      return lastSync;
    }
    app.push('sync', { state: 'running', message: 'Starting…', reason });
    try {
      const result = await syncOnce({
        key, space: settings().space, replica, keys, blobs,
        onStatus: (message) => app.push('sync', { state: 'running', message }),
      });
      lastSync = result;
      app.push('sync', { state: 'done', ...result });
      if (result.changed.length || result.downloaded) changed({ arrived: result.changed });
      return result;
    } catch (err) {
      const msg = String(err?.message ?? err);
      lastSync = { ok: false, wrongPhrase: err instanceof WrongPhraseError, error: msg.replace(/lx_[A-Za-z0-9_-]+|tk_[A-Za-z0-9_-]+/g, '[key]'), at: Date.now() };
      app.push('sync', { state: 'error', ...lastSync });
      return lastSync;
    }
  })().finally(() => { syncing = null; });
  return syncing;
}

export const api = {
  async state() {
    return { items: items(), settings: settings(), hasKey: await hasKey(), phrase: { set: !!keys, id: keys?.id ?? null }, lastSync, syncing: !!syncing, volume: volumeName(settings().space) };
  },

  addText({ text }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Write something first.');
    if (text.length > MAX_TEXT) throw new Error(`Notes can be up to ${MAX_TEXT.toLocaleString()} characters.`);
    const id = crypto.randomUUID();
    replica.put(id, { kind: 'text', text, from: settings().machine, createdAt: Date.now() });
    changed();
    return { id };
  },

  editText({ id, text }) {
    const old = replica.get(id);
    if (!old || old.kind !== 'text') throw new Error('That note is gone.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('A note cannot be empty. Delete it instead.');
    if (text === old.text) return { id };
    replica.put(id, { ...old, text, editedAt: Date.now(), editedBy: settings().machine });
    changed();
    return { id };
  },

  async addImage({ b64, mime, name }) {
    if (!/^image\/(png|jpeg|gif|webp|svg\+xml|heic|avif)$/.test(mime ?? '')) throw new Error('Only images can be added.');
    const bytes = fromB64(b64);
    if (!bytes.length) throw new Error('That image is empty.');
    if (bytes.length > MAX_IMAGE) throw new Error('Images can be up to 15 MB.');
    const hash = await sha256(bytes);
    if (!(await blobs.has(hash))) await tjs.writeFile(`${blobDir}/${hash}`, bytes);
    const id = crypto.randomUUID();
    replica.put(id, { kind: 'image', blob: hash, mime, name: String(name ?? '').slice(0, 200), size: bytes.length, from: settings().machine, createdAt: Date.now() });
    changed();
    return { id };
  },

  // Put an item between two neighbours on the board: `above` and `below` are their ids (or null at an end).
  move({ id, above, below }) {
    const value = replica.get(id);
    if (!value) throw new Error('That note is gone.');
    const hi = above ? replica.get(above) : null;
    const lo = below ? replica.get(below) : null;
    let pos;
    if (hi && lo) pos = (place(hi) + place(lo)) / 2;
    else if (hi) pos = place(hi) - 1000;
    else if (lo) pos = Math.max(place(lo) + 1, Date.now()); // top: stays below notes added later
    else return { id };
    if (pos === place(value)) return { id };
    replica.put(id, { ...value, pos });
    changed();
    return { id };
  },

  remove({ id }) {
    if (replica.get(id)) replica.remove(id);
    changed();
    return { ok: true };
  },

  async image({ hash, mime }) {
    if (!isHash(hash) || !(await blobs.has(hash))) return null;
    return `data:${/^image\//.test(mime) ? mime : 'image/png'};base64,${toB64(await blobs.read(hash))}`;
  },

  saveSettings({ machine, space }) {
    if (typeof machine === 'string') replica.setMeta('setting:machine', machine.trim().slice(0, 60));
    if (typeof space === 'string') replica.setMeta('setting:space', space.trim().slice(0, 40) || 'default');
    return { settings: settings(), volume: volumeName(settings().space) };
  },

  async saveKey({ key }) {
    key = String(key ?? '').trim();
    if (!/^(lx|tk)_[A-Za-z0-9_-]{8,}$/.test(key)) throw new Error('That does not look like a Luxor API key (it starts with lx_).');
    await app.secrets.set(SECRET, key);
    return { ok: true };
  },

  async clearKey() {
    await app.secrets.delete(SECRET);
    return { ok: true };
  },

  // ----- recovery phrase -----
  // A fresh phrase to show the user. Not saved until they confirm with savePhrase.
  newPhrase() {
    return newPhrase();
  },

  async savePhrase({ phrase }) {
    const canonical = await checkPhrase(phrase);
    const derived = await deriveKeys(canonical);
    await app.secrets.set(PHRASE, canonical);
    keys = derived;
    return { set: true, id: keys.id };
  },

  // Shown only after Touch ID / the account password.
  async showPhrase() {
    if (!(await app.authenticate('show your Ferry recovery phrase'))) throw new Error('Not confirmed.');
    return { phrase: await app.secrets.get(PHRASE) };
  },

  async forgetPhrase() {
    await app.secrets.delete(PHRASE);
    keys = null;
    return { set: false };
  },

  sync({ reason } = {}) {
    return runSync(reason ?? 'manual');
  },
};

export async function init(a) {
  app = a;
  const dir = (await app.paths()).data;
  blobDir = `${dir}/blobs`;
  await tjs.makeDir(blobDir, { recursive: true });
  const db = new Database(`${dir}/ferry.db`);
  db.exec('PRAGMA journal_mode = WAL');
  replica = new Replica(db);
  try {
    const saved = await app.secrets.get(PHRASE);
    if (saved) keys = await deriveKeys(saved);
  } catch {}
}
