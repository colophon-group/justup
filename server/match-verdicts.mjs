// Stored verdicts of the AI filter and the reads that join them to the search
// tables. Read when changing how a verdict is kept, or the speed of an AI page.
import { createHash } from 'node:crypto';
import { lastWrittenRow } from './job-search.mjs';
import { DAY_MS } from './store.mjs';

/** How long a verdict is kept, and an unused link to its condition. */
export const RETENTION_MS = 7 * DAY_MS;
export const DECISIONS = ['accepted', 'rejected', 'insufficient_evidence'];
/** Verdicts kept in total; those closest to their expiry go first. */
export const MAX_VERDICTS = 131_072;
// Up to this many accepted verdicts, a condition's accepted postings are found
// from the verdicts. With more, the next ones are near in the feed.
const FEW_ACCEPTED = 2000;
const REMEMBERED_SEARCHES = 2000;

// The verdict that counts for a posting: for its current text and not expired.
// `ifnull` also keeps the join an outer one, so the feed is always walked in order.
const DECISION = "ifnull(v.decision,'undecided')";
const FEED = `justup_job_feed f LEFT JOIN justup_match_decisions v ON v.condition_id=? AND v.first_seen_at=f.first_seen_at AND v.job_id=f.id
  AND v.evidence_key=f.evidence_key AND v.expires_at>?`;
const STORED = `justup_match_decisions v INDEXED BY justup_match_decisions_shown
  CROSS JOIN justup_job_feed f ON f.first_seen_at=v.first_seen_at AND f.id=v.job_id AND f.evidence_key=v.evidence_key`;
// `<>'rejected'` repeats what the first half says: the partial index needs it.
const DECIDED_AS = "v.condition_id=? AND v.decision=? AND v.decision<>'rejected' AND v.expires_at>?";
const NEWEST_FIRST = 'ORDER BY f.first_seen_at DESC,f.id';

// The place just above a row, from which a walk finds it again.
const justAbove = ({ first, id }) => ({ first, id: id.slice(0, -1) });
/** Whether row `a` ({first, id}) comes before row `b` in the feed. */
export const precedes = (a, b) => a.first > b.first || a.first === b.first && a.id < b.id;

/**
 * Reads take a `search` ({ownerId, searchId, revision, conditionHash, match})
 * and a `range` ({name, lower, upper}): bounds of the first observation, under a
 * name that says whose they are. Several reads that must agree belong in one
 * transaction, since a sweep in another process can end between two of them.
 */
export function createVerdicts({ db, now, generation }) {
  // Tables that kept a list of candidates for each search. Their rows name owners, and no deletion reaches them.
  for (const table of ['cursors', 'jobs', 'verdict_links', 'verdicts', 'scans']) db.exec(`DROP TABLE IF EXISTS justup_match_${table}`);
  db.exec(`
    -- One number for each condition and classifier version, never reused. No owner here.
    CREATE TABLE IF NOT EXISTS justup_match_conditions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE,
      changes INTEGER NOT NULL DEFAULT 0, -- grows whenever verdicts are kept
      removals INTEGER NOT NULL DEFAULT 0 -- grows whenever verdicts are deleted before they expire
    ) STRICT;
    -- Stored in feed order, so a walk down the feed reads neighbouring verdicts.
    CREATE TABLE IF NOT EXISTS justup_match_decisions (
      condition_id INTEGER NOT NULL, first_seen_at INTEGER NOT NULL, job_id TEXT NOT NULL,
      evidence_key TEXT NOT NULL, -- justup_job_feed.evidence_key of the posting that was judged
      decision TEXT NOT NULL CHECK (decision IN ('accepted','rejected','insufficient_evidence')),
      expires_at INTEGER NOT NULL, PRIMARY KEY (condition_id, first_seen_at DESC, job_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_match_decisions_shown ON justup_match_decisions(condition_id, decision, first_seen_at DESC, job_id) WHERE decision<>'rejected';
    CREATE INDEX IF NOT EXISTS justup_match_decisions_expiry ON justup_match_decisions(expires_at);
    -- Which searches use a condition. Verdicts of a condition without a link are deleted.
    CREATE TABLE IF NOT EXISTS justup_match_links (
      owner_id TEXT NOT NULL, search_id TEXT NOT NULL, condition_id INTEGER NOT NULL, used_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, search_id, condition_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_match_links_condition ON justup_match_links(condition_id);`);

  // Null until some search has linked the condition: then no verdict joins.
  const conditionId = ({ conditionHash }) => db.prepare('SELECT id FROM justup_match_conditions WHERE hash=?').get(conditionHash)?.id ?? null;

  // Postings of a search below the row `after` and above the row `before` when given.
  function bounds(search, { lower, upper }, { after = null, before = null } = {}) {
    const values = [Math.max(lower, before?.first ?? lower), Math.min(upper, after?.first ?? upper)];
    let sql = 'f.first_seen_at>=? AND f.first_seen_at<=?';
    if (after) { sql += ' AND (f.first_seen_at<? OR f.id>?)'; values.push(after.first, after.id); }
    if (before) { sql += ' AND (f.first_seen_at>? OR f.id<?)'; values.push(before.first, before.id); }
    return { sql: sql + search.match.sql, values: [...values, ...search.match.values] };
  }
  // Rows found by walking the feed, newest first.
  function walk(search, range, decisions, { limit = -1, ...place } = {}) {
    const { sql, values } = bounds(search, range, place);
    return db.prepare(`SELECT f.first_seen_at AS first,f.id,f.evidence_key AS evidenceKey,${DECISION} AS decision FROM ${FEED}
      WHERE ${sql} AND f.evidence_key IS NOT NULL AND ${DECISION} IN (${decisions.map(() => '?')}) ${NEWEST_FIRST} LIMIT ?`)
      .all(conditionId(search), now(), ...values, ...decisions, limit);
  }
  // The same rows with one decision, found from the verdicts.
  function stored(what, search, range, decision, { limit = -1, ...place } = {}) {
    const { sql, values } = bounds(search, range, place);
    // The bounds hold for both tables; on the verdicts they are an index range.
    const [lower, upper] = values;
    return db.prepare(`SELECT ${what} FROM ${STORED} WHERE ${DECIDED_AS} AND v.first_seen_at>=? AND v.first_seen_at<=? AND ${sql}
      ORDER BY v.first_seen_at DESC,v.job_id LIMIT ?`).all(conditionId(search), decision, now(), lower, upper, ...values, limit);
  }
  const fewAccepted = (search) => db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM justup_match_decisions v INDEXED BY justup_match_decisions_shown
    WHERE v.condition_id=? AND v.decision='accepted' AND v.decision<>'rejected' LIMIT ?)`).get(conditionId(search), FEW_ACCEPTED).n < FEW_ACCEPTED;

  // Without a memory every read would pass all rejected postings again. For each
  // search and range: every matching posting from `upper` down to `place` is
  // decided, until `expires`, when the first of the verdicts there may end. A
  // row written by a sweep, a new revision, another condition or an early deletion starts over.
  const remembered = new Map();
  // The first expiry among the condition's verdicts in a stretch, whatever else the search filters.
  const firstExpiry = (id, lower, upper) => db.prepare('SELECT min(expires_at) AS at FROM justup_match_decisions WHERE condition_id=? AND first_seen_at>=? AND first_seen_at<=? AND expires_at>?')
    .get(id, lower, upper, now()).at ?? Infinity;
  /** The newest undecided posting, or null when all are decided. */
  function firstUndecided(search, range) {
    const { id = null, changes, removals } = db.prepare('SELECT id,changes,removals FROM justup_match_conditions WHERE hash=?').get(search.conditionHash) ?? {};
    const key = JSON.stringify([search.ownerId, search.searchId, range.name]);
    const version = JSON.stringify([search.revision, id, removals, generation(), lastWrittenRow(db)]);
    const last = remembered.get(key), known = last?.version === version && last.expires > now() ? last : null;
    const next = (within, after) => walk(search, within, ['undecided'], { after, limit: 1 })[0] ?? null;
    let row = null;
    if (known && range.upper > known.upper) row = next({ ...range, lower: known.upper + 1 });
    if (!row && !(known && known.place === null)) row = next(range, known?.place);
    // Kept verdicts can end sooner than those they replace, so any new one means looking at all of them.
    const expires = known && known.changes === changes ? Math.min(known.expires, firstExpiry(id, known.upper + 1, range.upper))
      : firstExpiry(id, row?.first ?? range.lower, range.upper);
    remembered.delete(key);
    remembered.set(key, { version, changes, expires, upper: range.upper, place: row && justAbove(row) });
    if (remembered.size > REMEMBERED_SEARCHES) remembered.delete(remembered.keys().next().value);
    return row;
  }
  return {
    firstUndecided,
    /** Undecided postings, newest first. */
    undecided(search, range, { limit, before }) {
      const first = firstUndecided(search, range);
      if (!first || before && !precedes(first, before)) return [];
      return walk(search, range, ['undecided'], { after: justAbove(first), before, limit });
    },
    /** Accepted postings, newest first. */
    accepted(search, range, options) {
      if (fewAccepted(search)) return stored('f.first_seen_at AS first,f.id', search, range, 'accepted', options);
      // Below the oldest accepted verdict there is nothing left to find.
      const oldest = db.prepare(`SELECT v.first_seen_at AS first FROM justup_match_decisions v INDEXED BY justup_match_decisions_shown
        WHERE v.condition_id=? AND v.decision='accepted' AND v.decision<>'rejected' ORDER BY v.first_seen_at LIMIT 1`).get(conditionId(search)).first;
      return walk(search, { ...range, lower: Math.max(range.lower, oldest) }, ['accepted'], options);
    },
    /** Which of the postings `ids` are accepted. */
    acceptedOf: (search, ids) => new Set(db.prepare(`SELECT f.id FROM justup_jobs j INDEXED BY sqlite_autoindex_justup_jobs_1
      CROSS JOIN justup_job_feed f ON f.first_seen_at=j.first_seen_at AND f.id=j.id
      JOIN justup_match_decisions v ON v.condition_id=? AND v.first_seen_at=f.first_seen_at AND v.job_id=f.id AND v.evidence_key=f.evidence_key
      WHERE j.id IN (SELECT value FROM json_each(?)) AND v.decision='accepted' AND v.expires_at>?`).all(conditionId(search), JSON.stringify(ids), now()).map((row) => row.id)),
    /** A number that differs once verdicts of the condition were kept. */
    changes: ({ conditionHash }) => db.prepare('SELECT changes FROM justup_match_conditions WHERE hash=?').get(conditionHash)?.changes ?? null,
    countAccepted: (search, range, options) => stored('count(*) AS n', search, range, 'accepted', options)[0].n,
    /** Whether any posting has a verdict. */
    anyDecided: (search, range) => db.prepare('SELECT 1 FROM justup_match_decisions WHERE condition_id=? AND first_seen_at>=? AND first_seen_at<=? LIMIT 1')
      .get(conditionId(search), range.lower, range.upper) !== undefined && walk(search, range, DECISIONS, { limit: 1 }).length > 0,
    /** Whether any posting lacks the evidence for a verdict. */
    anyLacking(search, range) {
      if (stored('1', search, range, 'insufficient_evidence', { limit: 1 }).length) return true;
      const { sql, values } = bounds(search, range);
      return db.prepare(`SELECT 1 FROM justup_job_feed f INDEXED BY justup_job_feed_unjudged WHERE f.evidence_key IS NULL AND ${sql} LIMIT 1`).get(...values) !== undefined;
    },

    /** Note that a search uses its condition; returns the number of the condition. */
    link(search) {
      db.prepare('INSERT INTO justup_match_conditions(hash) VALUES(?) ON CONFLICT DO NOTHING').run(search.conditionHash);
      const id = conditionId(search);
      db.prepare('INSERT INTO justup_match_links VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET used_at=excluded.used_at').run(search.ownerId, search.searchId, id, now());
      return id;
    },
    conditionId,
    /**
     * Keep verdicts ([{first, id, evidenceKey, decision, keepMs}]) for the text
     * that was judged. They belong to a condition, so only the search's link to
     * it is needed, never a lease or the revision. Returns how many were kept.
     */
    save(search, verdicts) {
      const id = conditionId(search);
      if (!db.prepare('SELECT 1 FROM justup_match_links WHERE owner_id=? AND search_id=? AND condition_id=?').get(search.ownerId, search.searchId, id)) return 0;
      const insert = db.prepare(`INSERT INTO justup_match_decisions VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
        evidence_key=excluded.evidence_key,decision=excluded.decision,expires_at=excluded.expires_at`);
      for (const { first, id: jobId, evidenceKey, decision, keepMs = RETENTION_MS } of verdicts) insert.run(id, first, jobId, evidenceKey, decision, now() + keepMs);
      db.prepare('UPDATE justup_match_conditions SET changes=changes+1 WHERE id=?').run(id);
      return verdicts.length;
    },
    /** Delete expired verdicts and those over the limit, by the expiry index. */
    prune() {
      db.prepare('DELETE FROM justup_match_decisions WHERE expires_at<=?').run(now());
      const early = db.prepare('DELETE FROM justup_match_decisions WHERE expires_at<=(SELECT expires_at FROM justup_match_decisions ORDER BY expires_at DESC LIMIT 1 OFFSET ?) RETURNING condition_id').all(MAX_VERDICTS);
      for (const id of new Set(early.map((row) => row.condition_id))) db.prepare('UPDATE justup_match_conditions SET removals=removals+1 WHERE id=?').run(id);
    },
    /** Delete the links a condition selects, and what no other search links. */
    unlink(where, ...values) {
      const ids = new Set(db.prepare(`DELETE FROM justup_match_links WHERE ${where} RETURNING condition_id`).all(...values).map((row) => row.condition_id));
      for (const id of ids) {
        if (db.prepare('SELECT 1 FROM justup_match_links WHERE condition_id=? LIMIT 1').get(id)) continue;
        db.prepare('DELETE FROM justup_match_decisions WHERE condition_id=?').run(id);
        db.prepare('DELETE FROM justup_match_conditions WHERE id=?').run(id);
      }
    },
    /** Copy a visitor's links to the account it became. */
    copyLinks: (from, to) => db.prepare('INSERT OR IGNORE INTO justup_match_links SELECT ?,search_id,condition_id,used_at FROM justup_match_links WHERE owner_id=?').run(to, from),
  };
}
/** Identifies a condition as one classifier version judges it. */
export const conditionHash = (condition, version) => createHash('sha256').update(JSON.stringify([condition, version])).digest('hex');
