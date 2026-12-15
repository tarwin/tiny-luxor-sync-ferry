// Ferry sync core: last-writer-wins rows over SQLite.
// Runs unchanged on txiki.js (tjs:sqlite) in the app and on Node (node:sqlite) in the cloud sandbox,
// so it only uses what both share: db.exec(sql) and db.prepare(sql).all(...)/.run(...). No imports.
//
// Every write gets a hybrid clock (wall ms, never going backwards) and the writing machine's site id.
// When two machines change the same row, the higher clock wins; equal clocks fall back to the site id,
// so every copy picks the same winner. db_version is a local counter used to find "changes since".

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS ferry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    value TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    clock INTEGER NOT NULL,
    site TEXT NOT NULL,
    db_version INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS items_db_version ON items(db_version);
`;

export class Replica {
  constructor(db) {
    this.db = db;
    db.exec(SCHEMA);
    let site = this.meta('site_id');
    if (!site) {
      site = crypto.randomUUID();
      this.setMeta('site_id', site);
    }
    this.siteId = site;
  }

  meta(key) {
    return this.db.prepare('SELECT value FROM ferry_meta WHERE key = ?').all(key)[0]?.value ?? null;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO ferry_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  #num(key) {
    return Number(this.meta(key) ?? 0);
  }

  #tick(seen = 0) {
    const next = Math.max(Date.now(), this.#num('clock') + 1, seen + 1);
    this.setMeta('clock', next);
    return next;
  }

  #write(row) {
    const v = this.#num('db_version') + 1;
    this.setMeta('db_version', v);
    this.db.prepare(`
      INSERT INTO items (id, value, deleted, clock, site, db_version) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, deleted = excluded.deleted,
        clock = excluded.clock, site = excluded.site, db_version = excluded.db_version
    `).run(row.id, row.value, row.deleted ? 1 : 0, row.clock, row.site, v);
  }

  tx(fn) {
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
    this.tx(() => this.#write({ id, value: JSON.stringify(value), deleted: 0, clock: this.#tick(), site: this.siteId }));
  }

  remove(id) {
    this.tx(() => this.#write({ id, value: null, deleted: 1, clock: this.#tick(), site: this.siteId }));
  }

  get(id) {
    const row = this.db.prepare('SELECT value FROM items WHERE id = ? AND deleted = 0').all(id)[0];
    return row ? JSON.parse(row.value) : null;
  }

  // Live rows, with who wrote the winning version and when.
  list() {
    return this.db.prepare('SELECT id, value, clock, site FROM items WHERE deleted = 0').all()
      .map((r) => ({ id: r.id, value: JSON.parse(r.value), clock: r.clock, site: r.site }));
  }

  get version() {
    return this.#num('db_version');
  }

  // Rows changed after `version`. onlySite / exceptSite filter by who wrote the winning version.
  changesSince(version, { onlySite, exceptSite } = {}) {
    let sql = 'SELECT id, value, deleted, clock, site FROM items WHERE db_version > ?';
    const args = [version];
    if (onlySite) { sql += ' AND site = ?'; args.push(onlySite); }
    if (exceptSite) { sql += ' AND site != ?'; args.push(exceptSite); }
    sql += ' ORDER BY db_version';
    return { site: this.siteId, upTo: this.version, rows: this.db.prepare(sql).all(...args).map((r) => ({ ...r })) };
  }

  // Merge rows from another copy. Returns the ids that changed here.
  apply(rows) {
    return this.tx(() => {
      const changed = [];
      let maxSeen = 0;
      for (const r of rows) {
        maxSeen = Math.max(maxSeen, r.clock);
        const local = this.db.prepare('SELECT clock, site FROM items WHERE id = ?').all(r.id)[0];
        if (!local || r.clock > local.clock || (r.clock === local.clock && r.site > local.site)) {
          this.#write(r);
          changed.push(r.id);
        }
      }
      if (maxSeen) this.#tick(maxSeen);
      return changed;
    });
  }
}
