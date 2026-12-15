// Can we drive Luxor with plain fetch (no SDK, no HTTP/2)? That is all a TinyJS backend has.
// Run: node --env-file=.env scripts/fetch-probe.mjs
const KEY = process.env.LUXOR_API_KEY;
const API = 'https://api.luxor.ai/tenki.sandbox.v1.SandboxService';
const DP = 'tenki.sandbox.v1.SandboxSessionDataPlaneService';
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

async function rpc(url, body, extra = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', Authorization: `Bearer ${KEY}`, ...extra },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url.split('/').pop()} -> ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const t0 = Date.now();
const lap = (msg) => console.log(`${String(Date.now() - t0).padStart(5)} ms  ${msg}`);

const { volumes } = await rpc(`${API}/ListVolumes`, {});
const vol = volumes.find((v) => v.name === 'tiny-sync-cloud');
lap(`volume: ${vol ? vol.name : 'none'}`);

const created = await rpc(`${API}/CreateSession`, {
  ownerType: 'SERVICE', ownerId: 'self', cpuCores: 1, memoryMb: 1024, waitReady: true, name: 'tiny-sync-fetch-probe',
  volumes: vol ? [{ volumeId: vol.id, mountPath: '/mnt/tinysync' }] : [],
});
const sessionId = created.session?.id;
let endpoint = created.dataPlaneEndpoint ?? '';
if (endpoint && !/^https?:\/\//.test(endpoint)) endpoint = `https://${endpoint}`;
const cert = created.credential?.credential;
lap(`session ${sessionId} state=${created.session?.state} dataPlane=${endpoint ? 'yes' : 'no'} cert=${cert ? 'yes' : 'no'}`);

try {
  const dp = (method, body) => rpc(`${endpoint}/${DP}/${method}`, { request: { sessionId, ...body } }, { 'x-tenki-session-cert': cert });

  await dp('WriteFile', { path: '/home/tenki/hello.txt', content: b64('written by plain fetch') });
  lap('WriteFile ok');

  const exec = await rpc(`${API}/ExecuteCommand`, {
    sessionId, command: 'bash', timeout: '30s',
    args: ['-lc', "{ cat /home/tenki/hello.txt; echo; node --version; sqlite3 /mnt/tinysync/cloud.db 'select count(*) from items' 2>&1; } > /home/tenki/out.txt"],
  });
  lap(`ExecuteCommand status=${exec.execution?.status} exit=${exec.execution?.exitCode ?? 0}`);

  const out = await dp('ReadFile', { path: '/home/tenki/out.txt' });
  lap(`ReadFile:\n${unb64(out.response?.content ?? '')}`);
} finally {
  if (sessionId) {
    await rpc(`${API}/TerminateSession`, { sessionId });
    lap('terminated');
  }
}
