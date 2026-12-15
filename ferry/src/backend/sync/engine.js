// One Ferry sync: start a Luxor Sandbox with this space's volume, push this machine's changes,
// pull everyone else's, swap any missing images, shut the sandbox down.
//
// Topology is a star: every machine syncs only with the cloud copy, so a machine pushes only rows
// it wrote itself (rows from others came from the cloud, which already has them or newer).
import { Luxor, LuxorError } from './luxor.js';
import { AGENT_FILES } from './agent-src.js';
import { encryptValue, decryptValue, encryptBlob, decryptBlob, blobName, makeKeycheck, verifyKeycheck } from './crypt.js';

export class WrongPhraseError extends Error {}

const HOME = '/home/tenki';
const CODE = `${HOME}/ferry`;
const VOL = `${HOME}/vol`;

export const volumeName = (space) => `ferry-${String(space || 'default').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'default'}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const busy = (err) => err instanceof LuxorError && (/in.?use|attached|failed_precondition|already/i.test(err.message) || err.code === 'failed_precondition');

// Another machine may hold the volume for a second or two while it syncs; wait and retry.
async function startWithRetry(luxor, opts, onStatus) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await luxor.start(opts);
    } catch (err) {
      if (!busy(err) || attempt >= 5) throw err;
      onStatus?.('Another machine is syncing, waiting…');
      // Watch the volume instead of guessing: start again as soon as it is free.
      if (!(await luxor.waitVolumeFree(opts.volumeId, 20_000))) await sleep(1000);
    }
  }
}

/**
 * @param {object} o
 * @param {string} o.key           Luxor API key
 * @param {string} o.space         space name (one volume per space)
 * @param {import('./core.js').Replica} o.replica
 * @param {object} o.keys          from crypt.deriveKeys(recovery phrase); everything in the cloud is encrypted with it
 * @param {object} o.blobs         { has(hash), read(hash), write(hash, bytes), referenced() }
 * @param {(msg:string)=>void} [o.onStatus]
 */
export async function syncOnce({ key, space, replica, keys, blobs, onStatus }) {
  if (!keys) throw new Error('Set up your recovery phrase first.');
  const t0 = Date.now();
  const luxor = new Luxor(key);
  const vname = volumeName(space);
  const pushKey = `push:${vname}`, pullKey = `pull:${vname}`, volKey = `volume:${vname}`;

  onStatus?.('Finding your cloud space…');
  let volumeId = replica.meta(volKey);
  if (!volumeId) {
    volumeId = (await luxor.ensureVolume(vname)).id;
    replica.setMeta(volKey, volumeId);
  }

  onStatus?.('Starting cloud sandbox…');
  let sb;
  try {
    sb = await startWithRetry(luxor, { name: `ferry-sync-${replica.siteId.slice(0, 8)}`, volumeId, mountPath: VOL }, onStatus);
  } catch (err) {
    // The volume was deleted in Luxor since we cached it: forget it and make a new one next time.
    if (err instanceof LuxorError && /volume/i.test(err.message) && /not.?found/i.test(err.message)) replica.setMeta(volKey, '');
    throw err;
  }

  try {
    onStatus?.('Exchanging changes…');
    // A fresh volume is owned by root; let the sandbox user write to it.
    const prep = await sb.run(['bash', '-c', `mkdir -p ${VOL}/blobs ${CODE} && chown tenki:tenki ${VOL} ${VOL}/blobs ${CODE} && if [ -f ${VOL}/keycheck ]; then echo keycheck; fi`], { user: 'root' });
    if (prep.exitCode !== 0) throw new Error(`cloud setup failed: ${prep.stderr.trim()}`);

    // Same phrase as the rest of this space? Checked before anything is pushed.
    if (prep.stdout.includes('keycheck')) {
      if (!(await verifyKeycheck(keys, await sb.readFile(`${VOL}/keycheck`)))) {
        throw new WrongPhraseError('This space was set up with a different recovery phrase. Use the same phrase as your other desktops.');
      }
    } else {
      await sb.writeFile(`${VOL}/keycheck`, await makeKeycheck(keys));
    }

    const push = replica.changesSince(Number(replica.meta(pushKey) ?? 0), { onlySite: replica.siteId });
    // Only clocks, site ids and random row ids stay readable: the cloud needs them to merge.
    const sealedRows = await Promise.all(push.rows.map(async (r) => ({ ...r, value: await encryptValue(keys, r.id, r.value) })));
    const since = Number(replica.meta(pullKey) ?? 0);
    await Promise.all([
      ...Object.entries(AGENT_FILES).map(([name, src]) => sb.writeFile(`${CODE}/${name}`, src)),
      sb.writeFile(`${CODE}/in.json`, JSON.stringify({ site: replica.siteId, rows: sealedRows, since })),
    ]);

    const res = await sb.run(['node', `${CODE}/agent.js`, 'exchange', `${VOL}/ferry.db`, `${CODE}/in.json`, `${VOL}/blobs`]);
    if (res.exitCode !== 0) throw new Error(`cloud merge failed: ${res.stderr.trim().slice(0, 300)}`);
    const out = JSON.parse(res.stdout);

    // Decrypt before merging. A row that fails to open (tampered, or not from Ferry) is left out.
    let skipped = 0;
    const opened = [];
    for (const r of out.rows) {
      try { opened.push({ ...r, value: await decryptValue(keys, r.id, r.value) }); } catch { skipped++; }
    }
    const changed = replica.apply(opened);
    replica.setMeta(pullKey, out.upTo);
    replica.setMeta(pushKey, push.upTo);

    // Images travel separately, encrypted, only when the other side lacks them. In the cloud they are
    // named by HMAC(hash), so the cloud can't recognise an image it has seen elsewhere.
    const cloudHas = new Set(out.blobs);
    const up = [], down = [];
    for (const h of blobs.referenced()) {
      const name = await blobName(keys, h);
      const local = await blobs.has(h);
      if (local && !cloudHas.has(name)) up.push([h, name]);
      if (!local && cloudHas.has(name)) down.push([h, name]);
    }
    if (up.length || down.length) onStatus?.(`Moving ${up.length + down.length} image${up.length + down.length === 1 ? '' : 's'}…`);
    for (const [h, name] of up) await sb.writeFile(`${VOL}/blobs/${name}`, await encryptBlob(keys, h, await blobs.read(h)));
    for (const [h, name] of down) {
      try { await blobs.write(h, await decryptBlob(keys, h, await sb.readFile(`${VOL}/blobs/${name}`))); } catch { skipped++; }
    }

    return { ok: true, pushed: push.rows.length, pulled: changed.length, changed, skipped, uploaded: up.length, downloaded: down.length, ms: Date.now() - t0, at: Date.now() };
  } finally {
    await sb.close().catch(() => {});
  }
}
