// A replica that lives in a Luxor Sandbox. Same shape as Replica, but async.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const here = new URL('.', import.meta.url);
const decode = (b) => new TextDecoder().decode(b);

export class LuxorReplica {
  // dbPath may sit on a mounted volume so the data outlives the sandbox.
  static async open(session, { dir = '/home/tenki/tinysync', dbPath = `${dir}/cloud.db` } = {}) {
    await session.exec(['mkdir', '-p', dir]);
    for (const f of ['tinysync.js', 'agent.js']) {
      await session.writeFile(`${dir}/${f}`, readFileSync(new URL(f, here), 'utf8'));
    }
    await session.writeFile(`${dir}/package.json`, '{"type":"module"}');
    const r = new LuxorReplica(session, dir, dbPath);
    r.siteId = await r.#call('site');
    return r;
  }

  constructor(session, dir, dbPath) {
    this.session = session;
    this.dir = dir;
    this.dbPath = dbPath;
  }

  async #call(cmd, arg) {
    const argv = ['node', `${this.dir}/agent.js`, this.dbPath, cmd];
    if (arg !== undefined) argv.push(String(arg));
    const res = await this.session.exec(argv, { timeoutMs: 30_000 });
    if (res.exitCode !== 0) throw new Error(`remote ${cmd} failed: ${decode(res.stderr).trim()}`);
    return JSON.parse(decode(res.stdout));
  }

  cursorFor(peerSite) {
    return this.#call('cursor', peerSite);
  }
  changesSince(version) {
    return this.#call('changes', version);
  }
  async apply(batch) {
    const file = `${this.dir}/batch-${randomUUID()}.json`;
    await this.session.writeFile(file, JSON.stringify(batch));
    try {
      return await this.#call('apply', file);
    } finally {
      await this.session.exec(['rm', '-f', file]);
    }
  }
  all() {
    return this.#call('all');
  }
  rows() {
    return this.#call('rows');
  }
}

export const CLOUD_MOUNT = '/mnt/tinysync';

// Start a sandbox with the named Luxor volume mounted, creating the volume the first time.
// The SQLite file lives on the volume, so it survives the sandbox closing.
export async function openCloud(sandbox, { volumeName = 'tiny-sync-cloud', sizeBytes = 1024 ** 3 } = {}) {
  let volume = (await sandbox.listVolumes()).find((v) => v.name === volumeName && v.state !== 'DELETING' && v.state !== 'DELETED');
  const created = !volume;
  if (!volume) volume = await sandbox.createVolume({ name: volumeName, sizeBytes });
  await sandbox.waitVolumeReady(volume.id);
  const session = await sandbox.create({ cpuCores: 1, memoryMb: 1024, volumes: [{ volumeId: volume.id, mountPath: CLOUD_MOUNT }] });
  // Fresh volumes are owned by root; let the sandbox user write the DB there.
  await session.exec(['chown', 'tenki:tenki', CLOUD_MOUNT], { user: 'root' });
  const replica = await LuxorReplica.open(session, { dbPath: `${CLOUD_MOUNT}/cloud.db` });
  return { session, replica, volume, created };
}
