// Tiny Sync: last-writer-wins row sync between SQLite files.
// Each replica tags every write with a logical clock and its site id.
// Sync pulls only rows changed since the last pull from that peer.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export class Replica {
  constructor(path, siteId) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS ts_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        value TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        clock INTEGER NOT NULL,
        site TEXT NOT NULL,
        db_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS items_db_version ON items(db_version);
      CREATE TABLE IF NOT EXISTS ts_cursors (peer TEXT PRIMARY KEY, last_version INTEGER NOT NULL);
    `);
    const stored = this.#meta('site_id');
    this.siteId = stored ?? siteId ?? randomUUID();
    if (!stored) this.#setMeta('site_id', this.siteId);
  }

  #meta(key) {
    return this.db.prepare('SELECT value FROM ts_meta WHERE key = ?').get(key)?.value;
  }
  #setMeta(key, value) {
    this.db.prepare('INSERT INTO ts_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }
  #counter(key) {
    return Number(this.#meta(key) ?? 0);
  }

  // Hybrid clock: wall time in ms, but never goes backwards and always moves past what we have seen.
  #tick(seen = 0) {
    const next = Math.max(Date.now(), this.#counter('clock') + 1, seen + 1);
    this.#setMeta('clock', next);
    return next;
  }
  #nextVersion() {
    const v = this.#counter('db_version') + 1;
    this.#setMeta('db_version', v);
    return v;
  }

  #write(row) {
    this.db.prepare(`
      INSERT INTO items (id, value, deleted, clock, site, db_version) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, deleted = excluded.deleted,
        clock = excluded.clock, site = excluded.site, db_version = excluded.db_version
    `).run(row.id, row.value, row.deleted, row.clock, row.site, this.#nextVersion());
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  put(id, value) {
    this.#tx(() => this.#write({ id, value: JSON.stringify(value), deleted: 0, clock: this.#tick(), site: this.siteId }));
  }

  delete(id) {
    this.#tx(() => this.#write({ id, value: null, deleted: 1, clock: this.#tick(), site: this.siteId }));
  }

  get(id) {
    const row = this.db.prepare('SELECT value FROM items WHERE id = ? AND deleted = 0').get(id);
    return row ? JSON.parse(row.value) : undefined;
  }

  all() {
    const rows = this.db.prepare('SELECT id, value FROM items WHERE deleted = 0 ORDER BY id').all();
    return Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.value)]));
  }

  // Every row with its sync metadata, deleted ones included. For debugging.
  rows() {
    return this.db.prepare('SELECT id, value, deleted, clock, site, db_version FROM items ORDER BY id').all();
  }

  changesSince(version) {
    return {
      site: this.siteId,
      upTo: this.#counter('db_version'),
      rows: this.db.prepare(
        'SELECT id, value, deleted, clock, site FROM items WHERE db_version > ? ORDER BY db_version'
      ).all(version),
    };
  }

  // Apply a batch from changesSince(). Returns how many rows changed here.
  apply({ site, upTo, rows }) {
    return this.#tx(() => {
      const getLocal = this.db.prepare('SELECT clock, site FROM items WHERE id = ?');
      let applied = 0;
      let maxSeen = 0;
      for (const r of rows) {
        maxSeen = Math.max(maxSeen, r.clock);
        const local = getLocal.get(r.id);
        const remoteWins = !local || r.clock > local.clock || (r.clock === local.clock && r.site > local.site);
        if (remoteWins) {
          this.#write(r);
          applied++;
        }
      }
      if (maxSeen) this.#tick(maxSeen);
      this.db.prepare('INSERT INTO ts_cursors (peer, last_version) VALUES (?, ?) ON CONFLICT(peer) DO UPDATE SET last_version = excluded.last_version')
        .run(site, upTo);
      return applied;
    });
  }

  cursorFor(peerSite) {
    return this.db.prepare('SELECT last_version FROM ts_cursors WHERE peer = ?').get(peerSite)?.last_version ?? 0;
  }

  pullFrom(peer) {
    return this.apply(peer.changesSince(this.cursorFor(peer.siteId)));
  }

  close() {
    this.db.close();
  }
}

// Two-way sync between two open replicas.
export function sync(a, b) {
  const intoA = a.pullFrom(b);
  const intoB = b.pullFrom(a);
  return { intoA, intoB };
}

// Two-way sync where either side may be remote (async), e.g. a LuxorReplica.
export async function syncAsync(a, b) {
  const intoA = await a.apply(await b.changesSince(await a.cursorFor(b.siteId)));
  const intoB = await b.apply(await a.changesSince(await b.cursorFor(a.siteId)));
  return { intoA, intoB };
}
