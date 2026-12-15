// Runs on the remote machine next to tinysync.js. One command per call, JSON out.
//   node agent.js <db> site
//   node agent.js <db> cursor <peerSite>
//   node agent.js <db> changes <sinceVersion>
//   node agent.js <db> apply <batch.json>
//   node agent.js <db> all
import { readFileSync } from 'node:fs';
import { Replica } from './tinysync.js';

const [dbPath, cmd, arg] = process.argv.slice(2);
const r = new Replica(dbPath);
const out = {
  site: () => r.siteId,
  cursor: () => r.cursorFor(arg),
  changes: () => r.changesSince(Number(arg)),
  apply: () => r.apply(JSON.parse(readFileSync(arg, 'utf8'))),
  all: () => r.all(),
  rows: () => ({ site: r.siteId, rows: r.rows() }),
}[cmd];
if (!out) {
  console.error(`unknown command: ${cmd}`);
  process.exit(2);
}
process.stdout.write(JSON.stringify(out()));
r.close();
