// Runs inside the Luxor Sandbox, on Node, next to core.js. One sync exchange per call.
//   node agent.js exchange <cloud.db> <in.json> <blobsDir>
// in.json: { site, rows, since }  ->  stdout JSON: { site, upTo, rows, blobs, applied }
// It applies the machine's rows, then returns cloud rows changed since `since` that the machine
// did not write itself, plus the list of image blobs the cloud already holds.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { Replica } from './core.js';

const [cmd, dbPath, inPath, blobsDir] = process.argv.slice(2);
if (cmd !== 'exchange') {
  console.error(`unknown command: ${cmd}`);
  process.exit(2);
}
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = DELETE'); // one file on the volume, nothing left half-written beside it
const cloud = new Replica(db);
const input = JSON.parse(readFileSync(inPath, 'utf8'));
const applied = cloud.apply(input.rows ?? []).length;
const out = cloud.changesSince(Number(input.since ?? 0), { exceptSite: input.site });
mkdirSync(blobsDir, { recursive: true });
out.blobs = readdirSync(blobsDir).filter((n) => /^[0-9a-f]{64}$/.test(n));
out.applied = applied;
db.close();
process.stdout.write(JSON.stringify(out));
