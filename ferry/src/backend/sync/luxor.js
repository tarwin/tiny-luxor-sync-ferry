// Luxor Sandbox client on plain fetch + the Connect protocol, for txiki.js (no SDK, no HTTP/2 library).
// Control plane: one-shot JSON calls. Data plane: file calls, plus Run as a Connect stream
// (the final status comes in the body, so fetch needs no trailers).
const API = 'https://api.luxor.ai/tenki.sandbox.v1.SandboxService';
const DP = 'tenki.sandbox.v1.SandboxSessionDataPlaneService';
const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromB64 = (s) => Uint8Array.from(atob(s ?? ''), (c) => c.charCodeAt(0));

function envelope(obj) {
  const body = enc.encode(JSON.stringify(obj));
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

function envelopeReader() {
  let buf = new Uint8Array(0);
  return (chunk) => {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf);
    next.set(chunk, buf.length);
    buf = next;
    const msgs = [];
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
      if (buf.length < 5 + len) break;
      msgs.push({ end: (buf[0] & 2) !== 0, msg: JSON.parse(dec.decode(buf.subarray(5, 5 + len))) });
      buf = buf.subarray(5 + len);
    }
    return msgs;
  };
}

export class LuxorError extends Error {
  constructor(where, status, body) {
    let code = '', message = body;
    try { ({ code = '', message = body } = JSON.parse(body)); } catch {}
    super(`${where}: ${message || status}`);
    this.code = code;
    this.status = status;
  }
}

export class Luxor {
  constructor(key) {
    this.key = key;
  }

  async #call(method, body) {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', Authorization: `Bearer ${this.key}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new LuxorError(method, res.status, text);
    return JSON.parse(text);
  }

  async #stream(method, body) {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1', Authorization: `Bearer ${this.key}` },
      body: envelope(body),
    });
    if (!res.ok) throw new LuxorError(method, res.status, await res.text());
    const msgs = envelopeReader()(new Uint8Array(await res.arrayBuffer()));
    const end = msgs.find((m) => m.end)?.msg;
    if (end?.error) throw new LuxorError(method, 200, JSON.stringify(end.error));
    return msgs.filter((m) => !m.end).map((m) => m.msg);
  }

  // Volumes: one per Ferry space. Created on first use.
  async findVolume(name) {
    const { volumes = [] } = await this.#call('ListVolumes', { search: name });
    return volumes.find((v) => v.name === name && !/DELET/.test(v.state)) ?? null;
  }

  async ensureVolume(name, sizeBytes = 1024 ** 3) {
    let vol = await this.findVolume(name);
    if (!vol) vol = (await this.#call('CreateVolume', { name, sizeBytes: String(sizeBytes) })).volume;
    for (let i = 0; i < 60 && !/AVAILABLE|IN_USE/.test(vol.state); i++) {
      await new Promise((r) => setTimeout(r, 500));
      vol = (await this.#call('GetVolume', { volumeId: vol.id })).volume;
    }
    return vol;
  }

  // Start a sandbox with the volume mounted. Waits for its data plane like the official SDK does:
  // right after CreateSession the route is NOT_READY, and calls to it get dropped.
  async start({ name, volumeId, mountPath }) {
    const c = await this.#call('CreateSession', {
      ownerType: 'SERVICE', ownerId: 'self', allowInbound: true, allowOutbound: true,
      cpuCores: 1, memoryMb: 1024, name,
      // A sync takes seconds. If the app dies mid-sync, this stops the sandbox anyway, freeing the volume
      // (it can attach to one sandbox at a time) instead of blocking every desktop for hours.
      maxDuration: '600s',
      volumes: volumeId ? [{ volumeId, mountPath }] : [],
    });
    const id = c.session?.id;
    try {
      const w = (await this.#stream('WaitSession', { sessionId: id })).pop() ?? {};
      let endpoint = (w.dataPlaneEndpoint || c.dataPlaneEndpoint || '').replace(/\/$/, '');
      if (endpoint && !/^https?:\/\//.test(endpoint)) endpoint = `https://${endpoint}`;
      // The credential ends in a newline; fetch's Headers would trim it, raw HTTP/2 would not.
      const cert = (w.credential?.credential || c.credential?.credential || '').trim();
      if (!endpoint || !cert) throw new Error('sandbox started without a data connection');
      return new Sandbox(this, id, endpoint, cert, volumeId);
    } catch (err) {
      await this.terminate(id).catch(() => {});
      throw err;
    }
  }

  terminate(sessionId) {
    return this.#call('TerminateSession', { sessionId });
  }

  async volumeState(volumeId) {
    return (await this.#call('GetVolume', { volumeId })).volume?.state ?? '';
  }

  // Poll until no sandbox holds the volume (up to timeoutMs). Returns true when it is free.
  async waitVolumeFree(volumeId, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (/AVAILABLE/.test(await this.volumeState(volumeId))) return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }

  detachVolume(sessionId, volumeId) {
    return this.#call('DetachVolume', { sessionId, volumeId });
  }
}

export class Sandbox {
  constructor(luxor, id, endpoint, cert, volumeId) {
    this.luxor = luxor;
    this.volumeId = volumeId;
    this.id = id;
    this.endpoint = endpoint;
    this.cert = cert;
  }

  #headers(type) {
    return { 'Content-Type': type, 'Connect-Protocol-Version': '1', 'x-tenki-session-cert': this.cert };
  }

  async #dp(method, request) {
    const res = await fetch(`${this.endpoint}/${DP}/${method}`, {
      method: 'POST',
      headers: this.#headers('application/json'),
      body: JSON.stringify({ request: { sessionId: this.id, ...request } }),
    });
    const text = await res.text();
    if (!res.ok) throw new LuxorError(method, res.status, text);
    return JSON.parse(text);
  }

  // Paths must be inside /home/tenki (the sandbox user's workdir).
  writeFile(path, data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    return this.#dp('WriteFile', { path, content: toB64(bytes) });
  }

  async readFile(path) {
    return fromB64((await this.#dp('ReadFile', { path })).response?.content);
  }

  // Run a command to completion and collect its output. user: 'root' runs it as root.
  async run(cmd, { user = '', timeoutMs = 60_000 } = {}) {
    const res = await fetch(`${this.endpoint}/${DP}/Run`, {
      method: 'POST',
      headers: this.#headers('application/connect+json'),
      body: envelope({ frame: { start: { sessionId: this.id, cmd, user, streamStdin: false, timeoutMs } } }),
    });
    if (!res.ok) throw new LuxorError('Run', res.status, await res.text());
    const read = envelopeReader();
    const out = [], err = [];
    let exit = null, end = null;
    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const { end: isEnd, msg } of read(value)) {
        if (isEnd) { end = msg; continue; }
        const f = msg.frame ?? {};
        if (f.stdout) out.push(fromB64(f.stdout));
        if (f.stderr) err.push(fromB64(f.stderr));
        if (f.exit) exit = f.exit;
      }
    }
    if (end?.error) throw new LuxorError('Run', 200, JSON.stringify(end.error));
    const join = (parts) => {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) { all.set(p, at); at += p.length; }
      return dec.decode(all);
    };
    return { stdout: join(out), stderr: join(err), exitCode: exit?.exitCode ?? 0, timedOut: !!exit?.timedOut };
  }

  // Flush and detach the volume before shutting down, so the next machine can attach it straight away
  // instead of waiting for the terminated sandbox to let go of it.
  async close() {
    if (this.volumeId) {
      try {
        await this.run(['sync'], { timeoutMs: 10_000 });
        await this.luxor.detachVolume(this.id, this.volumeId);
      } catch {}
    }
    await this.luxor.terminate(this.id);
  }
}
