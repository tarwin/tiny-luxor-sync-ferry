// Part 2: Luxor Run from txiki.js using only fetch (Connect streaming, no trailers).
// Run: node --env-file=.env scripts/with-env.mjs <tjs binary> run scripts/run-probe-tjs.mjs
import { createSession, terminate, envelope, envelopeReader, runStart, collectRun, DP } from './luxor-lite.mjs';

const KEY = tjs.env.LUXOR_API_KEY;
const t0 = Date.now();
const lap = (m) => console.log(`${String(Date.now() - t0).padStart(5)} ms  ${m}`);
lap(`txiki.js ${tjs.version}`);

const s = await createSession(KEY, { name: 'tiny-sync-run-probe-tjs' });
lap(`session ${s.id} route=${s.route}`);
try {
  const res = await fetch(`${s.endpoint.replace(/\/$/, '')}/${DP}/Run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1', 'x-tenki-session-cert': s.cert },
    body: envelope(runStart(s.id, ['bash', '-lc', 'echo hello from Run; node --version; echo oops >&2; exit 3'])),
  });
  lap(`response ${res.status} ${res.headers.get('content-type')}`);
  const read = envelopeReader();
  const msgs = [];
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const got = read(value);
    if (got.length) lap(`chunk: ${value.length} bytes -> ${got.map((m) => (m.flags & 2 ? 'END' : Object.keys(m.msg.frame ?? {})[0])).join(', ')}`);
    msgs.push(...got);
  }
  const r = collectRun(msgs);
  lap(`stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)} exit=${r.exit?.exitCode} end=${JSON.stringify(r.end)}`);
} catch (e) {
  lap(`error: ${e.message}`);
} finally {
  await terminate(KEY, s.id);
  lap('terminated');
}
