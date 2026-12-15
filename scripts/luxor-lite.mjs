// Minimal Luxor client on plain fetch + the Connect protocol. Runs in Node and txiki.js.
// No SDK, no node: imports. Pass the API key in; never log it.
export const API = 'https://api.luxor.ai/tenki.sandbox.v1.SandboxService';
export const DP = 'tenki.sandbox.v1.SandboxSessionDataPlaneService';

export const enc = new TextEncoder();
export const dec = new TextDecoder();
export const b64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function rpc(key, url, body, extra = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', Authorization: `Bearer ${key}`, ...extra },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url.split('/').pop()} -> ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Server-streaming Connect call over plain fetch: one enveloped request, enveloped messages back.
export async function rpcStream(key, url, body, extra = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1', Authorization: `Bearer ${key}`, ...extra },
    body: envelope(body),
  });
  if (!res.ok) throw new Error(`${url.split('/').pop()} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return envelopeReader()(new Uint8Array(await res.arrayBuffer()));
}

export async function createSession(key, opts = {}) {
  const c = await rpc(key, `${API}/CreateSession`, {
    ownerType: 'SERVICE', ownerId: 'self', allowInbound: true, allowOutbound: true, cpuCores: 1, memoryMb: 1024, ...opts,
  });
  // Like the SDK: wait until running, and take the data-plane endpoint + credential from WaitSession.
  // If anything fails after creation, terminate so no sandbox is left running.
  let r;
  try {
    const msgs = await rpcStream(key, `${API}/WaitSession`, { sessionId: c.session?.id });
    r = msgs.filter((m) => !(m.flags & 2)).map((m) => m.msg).pop();
    const end = msgs.find((m) => m.flags & 2)?.msg;
    if (!r || end?.error) throw new Error(`WaitSession: ${JSON.stringify(end?.error ?? 'no message')}`);
  } catch (err) {
    await terminate(key, c.session?.id).catch(() => {});
    throw err;
  }
  let endpoint = r.dataPlaneEndpoint ?? '';
  if (endpoint && !/^https?:\/\//.test(endpoint)) endpoint = `https://${endpoint}`;
  return { id: r.session?.id, state: r.session?.state, endpoint, cert: (r.credential?.credential || c.credential?.credential || "").trim(), route: r.routeStatus, createRoute: c.routeStatus };
}

export const terminate = (key, id) => rpc(key, `${API}/TerminateSession`, { sessionId: id });

// Connect streaming envelope: 1 flag byte, 4-byte big-endian length, then the JSON message.
export function envelope(obj, flags = 0) {
  const body = enc.encode(JSON.stringify(obj));
  const out = new Uint8Array(5 + body.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

// Feed raw response bytes in; get decoded messages out. flags & 2 marks the end-of-stream message.
export function envelopeReader() {
  let buf = new Uint8Array(0);
  return (chunk) => {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf); next.set(chunk, buf.length); buf = next;
    const msgs = [];
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
      if (buf.length < 5 + len) break;
      msgs.push({ flags: buf[0], msg: JSON.parse(dec.decode(buf.subarray(5, 5 + len))) });
      buf = buf.subarray(5 + len);
    }
    return msgs;
  };
}

export const runStart = (sessionId, cmd) => ({ frame: { start: { sessionId, cmd, streamStdin: false, timeoutMs: 30000 } } });
export const runHeaders = (key, cert) => ({
  'Content-Type': 'application/connect+json',
  'Connect-Protocol-Version': '1',
  Authorization: `Bearer ${key}`,
  'x-tenki-session-cert': cert,
});

// Turn decoded Run messages into { stdout, stderr, exit, end }.
export function collectRun(messages) {
  const out = { stdout: '', stderr: '', exit: null, end: null, kinds: [] };
  for (const { flags, msg } of messages) {
    if (flags & 2) { out.end = msg; continue; }
    const f = msg.frame ?? {};
    const kind = Object.keys(f)[0];
    out.kinds.push(kind);
    if (f.stdout) out.stdout += dec.decode(unb64(f.stdout));
    if (f.stderr) out.stderr += dec.decode(unb64(f.stderr));
    if (f.exit) out.exit = f.exit;
  }
  return out;
}
