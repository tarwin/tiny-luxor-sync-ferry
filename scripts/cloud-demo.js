// Laptop and desktop never talk directly: both sync through a SQLite DB in a Luxor Sandbox.
// Run: node --env-file=.env scripts/cloud-demo.js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LuxorSandbox } from '@luxorai/sandbox';
import { Replica, syncAsync } from '../src/tinysync.js';
import { LuxorReplica } from '../src/luxor-remote.js';

const dir = mkdtempSync(join(tmpdir(), 'tinysync-demo-'));
const laptop = new Replica(join(dir, 'laptop.db'), 'laptop');
const desktop = new Replica(join(dir, 'desktop.db'), 'desktop');
const session = await new LuxorSandbox().create({ cpuCores: 1, memoryMb: 1024 });
const step = (msg) => console.log(`- ${msg}`);

try {
  const cloud = await LuxorReplica.open(session);
  step(`cloud replica up in sandbox ${session.id ?? ''}`.trim());

  laptop.put('note:1', { text: 'written on the laptop' });
  step(`laptop -> cloud: ${JSON.stringify(await syncAsync(laptop, cloud))}`);
  step(`desktop <-> cloud: ${JSON.stringify(await syncAsync(desktop, cloud))}`);
  step(`desktop now has: ${JSON.stringify(desktop.get('note:1'))}`);

  desktop.put('note:2', { text: 'reply from the desktop' });
  await syncAsync(desktop, cloud);
  await syncAsync(laptop, cloud);
  step(`laptop now has: ${JSON.stringify(laptop.all())}`);

  const check = await session.exec(['sqlite3', `${cloud.dbPath}`, 'SELECT id, site, value FROM items ORDER BY id']);
  step(`rows inside the sandbox's SQLite file:\n${new TextDecoder().decode(check.stdout).trimEnd()}`);
} finally {
  await session.close();
  laptop.close();
  desktop.close();
  rmSync(dir, { recursive: true });
  step('sandbox closed');
}
