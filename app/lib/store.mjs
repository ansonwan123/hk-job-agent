import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let db;
let S;

export function init(path) {
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS clusters (
      fingerprint TEXT PRIMARY KEY,
      title       TEXT,
      company     TEXT,
      location    TEXT,
      first_seen  TEXT,
      last_seen   TEXT
    );
    CREATE TABLE IF NOT EXISTS postings (
      id             TEXT PRIMARY KEY,
      source         TEXT,
      source_id      TEXT,
      cluster        TEXT,
      title          TEXT,
      company        TEXT,
      location       TEXT,
      salary         TEXT,
      url            TEXT,
      posted         TEXT,
      description    TEXT,
      requisition_id TEXT,
      first_seen     TEXT,
      last_seen      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_postings_cluster ON postings(cluster);
    CREATE TABLE IF NOT EXISTS runs (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      at      TEXT,
      query   TEXT,
      sources TEXT,
      found   INTEGER,
      fresh   INTEGER
    );

    -- Ledger: one row per attempt, append-only. "Latest row per fingerprint"
    -- is the state; history is kept for audit and for retry decisions.
    CREATE TABLE IF NOT EXISTS applications (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL,
      source      TEXT NOT NULL,
      job_id      TEXT,
      mode        TEXT NOT NULL,   -- dry-run | submit
      status      TEXT NOT NULL,   -- review | submitted | failed | login-required | ...
      path        TEXT,
      steps       TEXT,            -- JSON array of funnel steps
      answers     TEXT,            -- JSON snapshot of what was asserted
      screenshot  TEXT,
      error       TEXT,
      at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_apps_fp ON applications(fingerprint, id DESC);
  `);
  S = {
    getPosting: db.prepare('SELECT first_seen FROM postings WHERE id = ?'),
    insertPosting: db.prepare(`INSERT INTO postings
      (id, source, source_id, cluster, title, company, location, salary, url, posted, description, requisition_id, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    touchPosting: db.prepare('UPDATE postings SET last_seen = ? WHERE id = ?'),
    getCluster: db.prepare('SELECT * FROM clusters WHERE fingerprint = ?'),
    insertCluster: db.prepare('INSERT INTO clusters (fingerprint, title, company, location, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)'),
    touchCluster: db.prepare('UPDATE clusters SET last_seen = ? WHERE fingerprint = ?'),
    insertRun: db.prepare('INSERT INTO runs (at, query, sources, found, fresh) VALUES (?, ?, ?, ?, ?)'),
    recentClusters: db.prepare('SELECT * FROM clusters ORDER BY last_seen DESC LIMIT ?'),
    searchClusters: db.prepare('SELECT * FROM clusters WHERE title LIKE ? OR company LIKE ? ORDER BY last_seen DESC LIMIT ?'),
    postingsByCluster: db.prepare('SELECT source, source_id, url, posted, salary FROM postings WHERE cluster = ? ORDER BY source'),
    counts: db.prepare('SELECT (SELECT COUNT(*) FROM clusters) AS clusters, (SELECT COUNT(*) FROM postings) AS postings'),
    sourcesSeen: db.prepare('SELECT source, COUNT(*) AS n FROM postings GROUP BY source ORDER BY n DESC'),
    recentRuns: db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?'),

    insertApp: db.prepare(`INSERT INTO applications
      (fingerprint, source, job_id, mode, status, path, steps, answers, screenshot, error, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    latestApp: db.prepare('SELECT * FROM applications WHERE fingerprint = ? ORDER BY id DESC LIMIT 1'),
    recentApps: db.prepare('SELECT * FROM applications ORDER BY id DESC LIMIT ?'),
    appsFor: db.prepare('SELECT * FROM applications WHERE fingerprint = ? ORDER BY id DESC LIMIT 20'),
    appStats: db.prepare(`SELECT status, COUNT(*) AS n FROM applications
      WHERE id IN (SELECT MAX(id) FROM applications GROUP BY fingerprint) GROUP BY status`),
    contactsSince: db.prepare("SELECT COUNT(*) AS n FROM applications WHERE mode = 'contact' AND status = 'contacted' AND at >= ?"),
  };
}

export function upsert(jobs) {
  const now = new Date().toISOString();
  const fresh = [];
  db.exec('BEGIN');
  try {
    for (const j of jobs) {
      if (S.getPosting.get(j.id)) {
        S.touchPosting.run(now, j.id);
        continue;
      }
      fresh.push(j.id);
      S.insertPosting.run(j.id, j.source, j.sourceId, j.cluster, j.title, j.company, j.location, j.salary, j.url, j.posted, j.description, j.requisitionId, now, now);
      if (!S.getCluster.get(j.cluster)) {
        S.insertCluster.run(j.cluster, j.title, j.company, j.location, now, now);
      } else {
        S.touchCluster.run(now, j.cluster);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { fresh };
}

export function recordRun({ query, sources, found, fresh }) {
  S.insertRun.run(new Date().toISOString(), query, sources, found, fresh);
}

function hydrate(rows) {
  return rows.map((c) => ({
    fingerprint: c.fingerprint,
    title: c.title,
    company: c.company,
    location: c.location,
    firstSeen: c.first_seen,
    lastSeen: c.last_seen,
    postings: S.postingsByCluster.all(c.fingerprint).map((p) => ({
      source: p.source,
      sourceId: p.source_id,
      url: p.url,
      posted: p.posted,
      salary: p.salary,
    })),
    application: hydrateApp(S.latestApp.get(c.fingerprint)),
  }));
}

function hydrateApp(a) {
  if (!a) return null;
  return {
    id: a.id,
    mode: a.mode,
    status: a.status,
    path: a.path,
    steps: a.steps ? JSON.parse(a.steps) : [],
    answers: a.answers ? JSON.parse(a.answers) : null,
    screenshot: a.screenshot,
    error: a.error,
    at: a.at,
  };
}

export function listClusters({ limit = 100, q = '' } = {}) {
  const rows = q ? S.searchClusters.all(`%${q}%`, `%${q}%`, limit) : S.recentClusters.all(limit);
  return hydrate(rows);
}

/** Same order as `ids`, skipping fingerprints not in the DB. */
export function clustersByIds(ids) {
  const rows = [];
  const seen = new Set();
  for (const f of ids) {
    if (seen.has(f)) continue;
    seen.add(f);
    const row = S.getCluster.get(f);
    if (row) rows.push(row);
  }
  return hydrate(rows);
}

export function postingFor(fingerprint, source) {
  return S.postingsByCluster.all(fingerprint).find((p) => p.source === source) || null;
}

export function recordApplication(app) {
  const now = new Date().toISOString();
  S.insertApp.run(
    app.fingerprint,
    app.source || 'jobsdb',
    app.jobId || null,
    app.mode,
    app.status,
    app.path || null,
    app.steps ? JSON.stringify(app.steps) : null,
    app.answers ? JSON.stringify(app.answers) : null,
    app.screenshot || null,
    app.error || null,
    now
  );
  const row = S.latestApp.get(app.fingerprint);
  return hydrateApp(row);
}

/** Ledger rule: an attempt in these states blocks another one unless forced. */
export const ACTIVE_STATUSES = new Set(['review', 'submitted']);

export function latestApplication(fingerprint) {
  return hydrateApp(S.latestApp.get(fingerprint));
}

export function applicationHistory(fingerprint) {
  return S.appsFor.all(fingerprint).map(hydrateApp);
}

/** How many contacts were sent since local midnight. */
export function contactsToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return S.contactsSince.get(d.toISOString()).n;
}

/**
 * Wipe the discovered-jobs tables. The application ledger is kept by default —
 * "clear what I found" should not erase "I already applied to X".
 */
/** Parse "30d+ ago", "22h ago", "3mo ago", "26d ago\n•\nExpiring" -> days. */
function postedDays(text) {
  const m = String(text || '').toLowerCase().match(/(\d+)\s*(mo|y|w|d|h)/);
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case 'h': return n / 24;
    case 'd': return n;
    case 'w': return n * 7;
    case 'mo': return n * 30;
    case 'y': return n * 365;
    default: return null;
  }
}

/** Truly-done fingerprints: never pruned, so the ledger and the list agree. */
const DONE_STATUSES = new Set(['submitted', 'already-applied', 'review', 'contacted', 'already-contacted']);

/**
 * Delete old jobs from the local store.
 *
 * by: 'posted' (default) -> the advert's own age, parsed from the posted text
 *     'seen'             -> last_seen older than N days
 * Jobs with a ledger record in a done state are kept unless keepApplied=false.
 * The ledger itself is never touched. dryRun only counts.
 */
export function pruneJobs({ olderThanDays = 7, by = 'posted', keepApplied = true, dryRun = false } = {}) {
  const days = Math.max(0, Number(olderThanDays) || 0);
  const protectedFp = keepApplied
    ? new Set(
        db.prepare('SELECT fingerprint, status FROM applications WHERE id IN (SELECT MAX(id) FROM applications GROUP BY fingerprint)')
          .all()
          .filter((r) => DONE_STATUSES.has(r.status))
          .map((r) => r.fingerprint)
      )
    : new Set();

  let stale = [];
  if (by === 'seen') {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    stale = db.prepare('SELECT id, cluster FROM postings WHERE last_seen < ?').all(cutoff)
      .map((r) => ({ id: r.id, cluster: r.cluster }));
  } else {
    stale = db.prepare('SELECT id, cluster, posted FROM postings').all()
      .filter((r) => {
        const d = postedDays(r.posted);
        return d !== null && d > days;
      })
      .map((r) => ({ id: r.id, cluster: r.cluster }));
  }
  stale = stale.filter((r) => !protectedFp.has(r.cluster));
  const touched = [...new Set(stale.map((r) => r.cluster))];

  if (dryRun) {
    const staleByCluster = new Map();
    for (const r of stale) staleByCluster.set(r.cluster, (staleByCluster.get(r.cluster) || 0) + 1);
    const orphans = touched.filter((c) => {
      const n = db.prepare('SELECT COUNT(*) AS n FROM postings WHERE cluster = ?').get(c).n;
      return n === staleByCluster.get(c);
    });
    return { olderThanDays: days, by, dryRun: true, postings: stale.length, clusters: orphans.length, protected: protectedFp.size };
  }

  db.exec('BEGIN');
  try {
    const delPost = db.prepare('DELETE FROM postings WHERE id = ?');
    for (const r of stale) delPost.run(r.id);
    const delCl = db.prepare('DELETE FROM clusters WHERE fingerprint = ?');
    let clusters = 0;
    for (const c of touched) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM postings WHERE cluster = ?').get(c).n;
      if (n === 0) { delCl.run(c); clusters++; }
    }
    db.exec('COMMIT');
    const left = S.counts.get();
    return {
      olderThanDays: days,
      by,
      dryRun: false,
      postings: stale.length,
      clusters,
      protected: protectedFp.size,
      left: { clusters: left.clusters, postings: left.postings },
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function clearJobs({ applications = false } = {}) {
  const before = S.counts.get();
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM postings');
    db.exec('DELETE FROM clusters');
    db.exec('DELETE FROM runs');
    if (applications) db.exec('DELETE FROM applications');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { postings: before.postings, clusters: before.clusters, applications: applications ? 'cleared' : 'kept' };
}

export function ledger() {
  return {
    recent: S.recentApps.all(200).map(hydrateApp),
    byStatus: S.appStats.all(),
  };
}

/** Escape hatch for the agent: one statement, read or write.
 *  DDL (drop/alter/create/attach/pragma/vacuum) is refused; the ledger is not
 *  protected here - the agent is trusted with the local file, same as the user.
 */
export function rawSql(statement, params = []) {
  const text = String(statement || '').trim().replace(/;\s*$/, '');
  if (!text) throw new Error('empty SQL');
  if (/;/.test(text)) throw new Error('one statement at a time');
  if (/^\s*(drop|alter|create|attach|detach|vacuum|pragma|replace|reindex|analyze)\b/i.test(text)) {
    throw new Error('DDL / pragma is not allowed through sql');
  }
  const st = db.prepare(text);
  const read = /^\s*(select|with|explain)\b/i.test(text);
  if (read) return { rows: st.all(...params).slice(0, 200) };
  const r = st.run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

export function stats() {
  const c = S.counts.get();
  return {
    clusters: c.clusters,
    postings: c.postings,
    bySource: S.sourcesSeen.all(),
    runs: S.recentRuns.all(10),
  };
}
