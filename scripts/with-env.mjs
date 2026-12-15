// Run another program with the env Node loaded from --env-file (so secrets never hit the command line).
// Usage: node --env-file=.env scripts/with-env.mjs <program> [args...]
import { spawnSync } from 'node:child_process';
const [cmd, ...args] = process.argv.slice(2);
const r = spawnSync(cmd, args, { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
