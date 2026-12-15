// Find which difference makes the data plane accept our HTTP/2 Run call.
import { connect } from 'node:http2';
import { create, toBinary, fromBinary } from '@bufbuild/protobuf';
import { SandboxSessionDataPlaneServiceRunRequestSchema as ReqS, SandboxSessionDataPlaneServiceRunResponseSchema as ResS } from '../node_modules/@luxorai/sandbox/dist/esm/internal/proto/tenki/sandbox/v1/sandbox_pb.js';
import { createSession, terminate, envelope, envelopeReader, runStart, collectRun, dec } from './luxor-lite.mjs';
const KEY = process.env.LUXOR_API_KEY;
const t0 = Date.now(); const lap = (m) => console.log(`${String(Date.now() - t0).padStart(5)} ms  ${m}`);
function h2call(origin, path, headers, body, connectOpts = {}) {
  return new Promise((resolve) => {
    const client = connect(origin, connectOpts);
    const chunks = []; let status = null, ctype = null, trailers = null, goaway = null;
    const done = (err) => { client.close(); resolve({ status, ctype, trailers, goaway, bytes: Buffer.concat(chunks), err: err?.message }); };
    client.on('error', done); client.on('goaway', (c) => { goaway = c; });
    const req = client.request({ ':method': 'POST', ':path': path, ...headers });
    req.on('response', (h) => { status = h[':status']; ctype = h['content-type']; });
    req.on('trailers', (t) => { trailers = t['grpc-status'] + ' ' + (t['grpc-message'] ?? ''); });
    req.on('data', (c) => chunks.push(c)); req.on('end', () => done()); req.on('error', done);
    req.end(body);
  });
}
const binEnvelope = (bytes) => { const o = new Uint8Array(5 + bytes.length); new DataView(o.buffer).setUint32(1, bytes.length); o.set(bytes, 5); return o; };
const s = await createSession(KEY, { name: 'tiny-sync-run-probe3' });
const ep = new URL(s.endpoint); const PATH = '/tenki.sandbox.v1.SandboxSessionDataPlaneService/Run';
const cmd = ['bash', '-lc', 'echo hello from Run; node --version; echo oops >&2; exit 3'];
const ident = { 'user-agent': 'luxor-sandbox-typescript/1.12.1 connect-es/2.1.2', 'x-luxor-client-family': 'typescript', 'x-luxor-client-generation': '1', 'x-luxor-client-runtime': 'node/26.15.0', 'x-luxor-client-version': '1.12.1' };
const grpc = (ct) => ({ 'content-type': ct, te: 'trailers', 'x-tenki-session-cert': s.cert });
const jsonBody = envelope(runStart(s.id, cmd));
const protoBody = binEnvelope(toBinary(ReqS, create(ReqS, { frame: { payload: { case: 'start', value: { sessionId: s.id, cmd, streamStdin: false, timeoutMs: 30000 } } } })));
const win = { settings: { initialWindowSize: 16 * 1024 * 1024 } };
const variants = [
  ['A json, plain', grpc('application/grpc+json'), jsonBody, {}],
  ['B json + identity headers', { ...grpc('application/grpc+json'), ...ident }, jsonBody, {}],
  ['C json + identity + window', { ...grpc('application/grpc+json'), ...ident }, jsonBody, win],
  ['D proto, plain', grpc('application/grpc+proto'), protoBody, {}],
  ['E proto + identity + window (= SDK)', { ...grpc('application/grpc+proto'), ...ident }, protoBody, win],
  ['F connect+json (no trailers needed)', { 'content-type': 'application/connect+json', 'connect-protocol-version': '1', 'x-tenki-session-cert': s.cert }, jsonBody, {}],
];
lap(`session ${s.id} ${s.state} route=${s.route} (at create: ${s.createRoute})`);
try {
  for (const [name, h, body, opts] of variants) {
    const r = await h2call(ep.origin, PATH, h, body, opts);
    let detail = '';
    if (r.bytes.length && /proto/.test(h['content-type'])) {
      const msgs = []; let b = new Uint8Array(r.bytes);
      while (b.length >= 5) { const n = new DataView(b.buffer, b.byteOffset).getUint32(1); const m = fromBinary(ResS, b.subarray(5, 5 + n)); msgs.push(m.frame?.payload); b = b.subarray(5 + n); }
      detail = msgs.map((p) => p?.case === 'stdout' || p?.case === 'stderr' ? `${p.case}:${JSON.stringify(dec.decode(p.value))}` : p?.case === 'exit' ? `exit:${p.value.exitCode}` : p?.case).join(' ');
    } else if (r.bytes.length) {
      const o = collectRun(envelopeReader()(new Uint8Array(r.bytes))); detail = `stdout=${JSON.stringify(o.stdout)} stderr=${JSON.stringify(o.stderr)} exit=${o.exit?.exitCode} end=${JSON.stringify(o.end)}`;
    }
    lap(`${name}: status=${r.status} goaway=${r.goaway} grpc=${r.trailers} err=${r.err ?? '-'} ${detail}`);
  }
} finally { await terminate(KEY, s.id); lap('terminated'); }
