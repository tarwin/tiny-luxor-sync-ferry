// Tiny Sync web server.
//   GET /                    public landing page, no data
//   GET /api/health          public health check
//   GET /debug/<DEBUG_TOKEN> read-only view of the cloud DB (secret link)
// Run: node --env-file=.env server.js
import { createServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { LuxorSandbox } from '@luxorai/sandbox';
import { openCloud } from './src/luxor-remote.js';

const PORT = Number(process.env.PORT ?? 8787);
const TOKEN = process.env.DEBUG_TOKEN ?? '';
if (TOKEN.length < 24) {
  console.error('DEBUG_TOKEN missing or too short (need 24+ chars). Refusing to start.');
  process.exit(1);
}

const sandbox = new LuxorSandbox();
const CACHE_MS = 15_000;
let cache = null; // { at, data }
let inflight = null; // one sandbox at a time: the volume attaches to one session

async function readCloud() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  inflight ??= (async () => {
    const t0 = Date.now();
    const { session, replica, volume } = await openCloud(sandbox);
    try {
      const { site, rows } = await replica.rows();
      const data = { site, rows, volume: volume.name, sessionId: session.id, ms: Date.now() - t0, at: new Date().toISOString() };
      cache = { at: Date.now(), data };
      return data;
    } finally {
      await session.close();
    }
  })().finally(() => { inflight = null; });
  return inflight;
}

// Compare hashes so length differences do not leak through timing.
const digest = (s) => createHash('sha256').update(s).digest();
const tokenOk = (given) => timingSafeEqual(digest(given), digest(TOKEN));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const page = (title, body) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; color: #1b1b1b; }
  h1 { font-size: 1.4rem; } .muted { color: #666; font-size: .9rem; }
  table { border-collapse: collapse; width: 100%; font-size: .9rem; }
  th, td { text-align: left; padding: .4rem .6rem; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
  th { background: #f6f6f6; } code { font-family: ui-monospace, monospace; font-size: .85rem; word-break: break-all; }
  tr.deleted td { color: #999; text-decoration: line-through; }
</style></head><body>${body}</body></html>`;

function landing() {
  return page('Tiny Sync', `
<h1>Tiny Sync</h1>
<p>Sync local SQLite data between your machines, and to a SQLite database in the cloud you can reach from anywhere.</p>
<p>Each machine keeps its own copy. When they sync, only changed rows travel, and when two machines edit the same row the later edit wins on every copy.</p>
<p class="muted">The cloud copy lives in a Luxor Sandbox with a storage volume, so it stays put between runs.</p>`);
}

function debugView(d) {
  const rows = d.rows.map((r) => `
<tr class="${r.deleted ? 'deleted' : ''}">
  <td><code>${esc(r.id)}</code></td>
  <td><code>${r.deleted ? '(deleted)' : esc(r.value)}</code></td>
  <td>${esc(r.site)}</td>
  <td>${esc(new Date(r.clock).toISOString())}</td>
  <td>${esc(r.db_version)}</td>
</tr>`).join('');
  return page('Tiny Sync debug', `
<h1>Cloud database</h1>
<p class="muted">Read-only. Volume <code>${esc(d.volume)}</code>, cloud site <code>${esc(d.site)}</code>.
Read at ${esc(d.at)} from sandbox <code>${esc(d.sessionId)}</code> in ${esc(d.ms)} ms (cached ${CACHE_MS / 1000}s).</p>
<table><thead><tr><th>id</th><th>value</th><th>written by</th><th>clock</th><th>version</th></tr></thead>
<tbody>${rows || '<tr><td colspan="5">No rows yet.</td></tr>'}</tbody></table>`);
}

function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(body);
}

const secretHeaders = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
  if (pathname === '/') return send(res, 200, landing());
  if (pathname === '/api/health') return send(res, 200, JSON.stringify({ ok: true }), 'application/json');
  const m = pathname.match(/^\/debug\/([^/]+)$/);
  if (m && tokenOk(m[1])) {
    try {
      return send(res, 200, debugView(await readCloud()), undefined, secretHeaders);
    } catch (err) {
      console.error('debug read failed:', err.message);
      return send(res, 502, page('Tiny Sync debug', `<h1>Could not read the cloud database</h1><p>${esc(err.message)}</p>`), undefined, secretHeaders);
    }
  }
  return send(res, 404, 'Not found', 'text/plain', m ? secretHeaders : {});
});

server.listen(PORT, () => console.log(`Tiny Sync on http://localhost:${PORT}`));
