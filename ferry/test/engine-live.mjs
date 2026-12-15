// Live end-to-end test of the Ferry sync engine inside txiki.js, against real Luxor.
// Two "desktops" (separate DBs and image folders) sync through a throwaway space.
// Run from ferry/: node --env-file=../.env ../scripts/with-env.mjs tjs run test/engine-live.mjs
import { Database } from 'tjs:sqlite';
import { Replica } from '../src/backend/sync/core.js';
import { syncOnce, volumeName, WrongPhraseError } from '../src/backend/sync/engine.js';
import { newPhrase, checkPhrase, deriveKeys } from '../src/backend/sync/crypt.js';
import { Luxor } from '../src/backend/sync/luxor.js';

const KEY = tjs.env.LUXOR_API_KEY;
const SPACE = `test-${Date.now().toString(36)}`;
const root = `${tjs.tmpDir}/ferry-live-${Date.now()}`;
const t0 = Date.now();
const log = (m) => console.log(`${String(Date.now() - t0).padStart(6)} ms  ${m}`);
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? '  PASS' : '  FAIL'}  ${what}`); if (!ok) failures++; };

// 0. Phrase handling (offline).
const phrase = await newPhrase();
check(phrase.split(' ').length === 12 && await checkPhrase(phrase) === phrase, 'new phrase is 12 words and validates');
check(await checkPhrase(phrase.toUpperCase().split(' ').map((w) => w.slice(0, 4)).join('  ')) === phrase, 'first-four-letter, any-case entry accepted');
check(await checkPhrase('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about') !== null, 'BIP39 test phrase validates');
let rejected = false;
try { await checkPhrase('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon'); } catch { rejected = true; }
check(rejected, 'bad checksum rejected');
const KEYS = await deriveKeys(phrase);

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function desktop(name, keys = KEYS) {
  const dir = `${root}/${name}`;
  await tjs.makeDir(`${dir}/blobs`, { recursive: true });
  const replica = new Replica(new Database(`${dir}/ferry.db`));
  const blobs = {
    has: async (h) => { try { await tjs.stat(`${dir}/blobs/${h}`); return true; } catch { return false; } },
    read: (h) => tjs.readFile(`${dir}/blobs/${h}`),
    write: (h, b) => tjs.writeFile(`${dir}/blobs/${h}`, b),
    referenced: () => new Set(replica.list().map((i) => i.value.blob).filter(Boolean)),
  };
  return { name, replica, blobs, sync: () => syncOnce({ key: KEY, space: SPACE, replica, keys, blobs, onStatus: (m) => log(`[${name}] ${m}`) }) };
}

const A = await desktop('laptop');
const B = await desktop('desktop');
log(`space ${SPACE}`);

// 1. Text + image from A reach B.
A.replica.put('n1', { kind: 'text', text: 'hello from the laptop', from: 'laptop', createdAt: Date.now() });
const img = new TextEncoder().encode('pretend this is a PNG ' + Date.now());
const h = hex(await crypto.subtle.digest('SHA-256', img));
await tjs.writeFile(`${root}/laptop/blobs/${h}`, img);
A.replica.put('i1', { kind: 'image', blob: h, mime: 'image/png', from: 'laptop', createdAt: Date.now() });

let r = await A.sync(); log(`A sync: ${JSON.stringify({ pushed: r.pushed, pulled: r.pulled, up: r.uploaded, down: r.downloaded, ms: r.ms })}`);
check(r.pushed === 2 && r.uploaded === 1, 'laptop pushed 2 rows and 1 image');
r = await B.sync(); log(`B sync: ${JSON.stringify({ pushed: r.pushed, pulled: r.pulled, up: r.uploaded, down: r.downloaded, ms: r.ms })}`);
check(B.replica.get('n1')?.text === 'hello from the laptop', 'desktop got the note');
check(r.downloaded === 1 && await B.blobs.has(h), 'desktop got the image');

// 2. Both edit the same note; the later edit wins everywhere. B also deletes the image.
A.replica.put('n1', { kind: 'text', text: 'laptop edit', from: 'laptop', createdAt: 1 });
await new Promise((res) => setTimeout(res, 20));
B.replica.put('n1', { kind: 'text', text: 'desktop edit (later)', from: 'desktop', createdAt: 1 });
B.replica.remove('i1');
await A.sync(); await B.sync(); r = await A.sync();
check(A.replica.get('n1')?.text === 'desktop edit (later)' && B.replica.get('n1')?.text === 'desktop edit (later)', 'same-note clash: later edit wins on both');
check(A.replica.get('i1') === null, 'delete on desktop reached laptop');

// 3. Nothing new -> nothing moves.
r = await B.sync();
check(r.pushed === 0 && r.pulled === 0 && r.uploaded === 0 && r.downloaded === 0, 'second sync moves nothing');

// 4. A desktop with another phrase is refused before pushing anything.
const C = await desktop('intruder', await deriveKeys(await newPhrase()));
C.replica.put('evil', { kind: 'text', text: 'should never arrive', createdAt: Date.now() });
let refused = false;
try { await C.sync(); } catch (e) { refused = e instanceof WrongPhraseError; log(`intruder: ${e.message}`); }
check(refused, 'different phrase refused');
await A.sync();
check(A.replica.get('evil') === null, 'nothing from the other phrase reached the space');

// 5. Look inside the cloud copy directly: no plaintext anywhere.
const luxor = new Luxor(KEY);
const vol = await luxor.findVolume(volumeName(SPACE));
await luxor.waitVolumeFree(vol.id, 20_000);
const sb = await luxor.start({ name: 'ferry-inspect', volumeId: vol.id, mountPath: '/home/tenki/vol' });
try {
  const r = await sb.run(['bash', '-c', 'cd /home/tenki/vol && sqlite3 ferry.db "select id, substr(value,1,40) from items" ; echo "---"; ls blobs; echo "---"; grep -rlaE "desktop edit|hello from|pretend this is" . || echo "no plaintext found"'], { user: 'root' });
  log(`cloud contents:\n${r.stdout.trim()}`);
  check(r.stdout.includes('no plaintext found'), 'cloud DB and images hold no plaintext');
} finally { await sb.close(); }

log(failures ? `${failures} FAILED` : 'all passed');
log(`(test volume "ferry-${SPACE}" left in Luxor; delete it there when done)`);
tjs.exit(failures ? 1 : 0);
