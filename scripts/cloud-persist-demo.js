// Proves the cloud DB outlives its sandbox: write in one sandbox, close it, read from a brand new one.
// Run: node --env-file=.env scripts/cloud-persist-demo.js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LuxorSandbox } from '@luxorai/sandbox';
import { Replica, syncAsync } from '../src/tinysync.js';
import { openCloud } from '../src/luxor-remote.js';

const sandbox = new LuxorSandbox();
const dir = mkdtempSync(join(tmpdir(), 'tinysync-persist-'));
const laptop = new Replica(join(dir, 'laptop.db'), 'laptop');
const desktop = new Replica(join(dir, 'desktop.db'), 'desktop');
const step = (msg) => console.log(`- ${msg}`);
const stamp = new Date().toISOString();

async function withCloud(label, fn) {
  const { session, replica, volume, created } = await openCloud(sandbox);
  step(`${label}: sandbox ${session.id} with volume "${volume.name}" (${created ? 'new' : 'existing'})`);
  try {
    return await fn(replica);
  } finally {
    await session.close();
    step(`${label}: sandbox closed`);
  }
}

try {
  await withCloud('run 1', async (cloud) => {
    laptop.put('note:persist', { text: 'saved from the laptop', at: stamp });
    step(`laptop -> cloud: ${JSON.stringify(await syncAsync(laptop, cloud))}`);
  });

  await withCloud('run 2', async (cloud) => {
    const seen = (await cloud.all())['note:persist'];
    step(`new sandbox still has: ${JSON.stringify(seen)}`);
    if (seen?.at !== stamp) throw new Error('cloud DB did not keep the row');
    step(`desktop <- cloud: ${JSON.stringify(await syncAsync(desktop, cloud))}`);
    step(`desktop now has: ${JSON.stringify(desktop.get('note:persist'))}`);
  });
} finally {
  laptop.close();
  desktop.close();
  rmSync(dir, { recursive: true });
}
