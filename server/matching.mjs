// Residual-only matching over an already authorized, primary-filtered candidate
// list. Read when changing durable scans, chronological delivery or private cleanup.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { tidy } from './maintenance.mjs';
import { canonicalCondition, CLASSIFIER_VERSION, fingerprint, JEV_MAX_CANDIDATES, listingEligible, planJevBatch } from './jev.mjs';

const DAY = 86_400_000, CURSOR_TTL = 600_000, RETENTION = 7 * DAY;
const sha = (v) => createHash('sha256').update(typeof v === 'string' ? v : canonical(v)).digest('hex');
function canonical(v) { return JSON.stringify(v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, JSON.parse(canonical(v[k]))]))
  : Array.isArray(v) ? v.map((x) => JSON.parse(canonical(x))) : v); }
const err = (code, status = 400) => Object.assign(new Error('Matching request could not finish.'), { code, status });
const tx = (db, fn) => { db.exec('BEGIN IMMEDIATE'); try { const v = fn(); db.exec('COMMIT'); return v; } catch (e) { db.exec('ROLLBACK'); throw e; } };
// How long a posting whose description could not be read stays unchecked, and
// how a check reads descriptions: this many at once, for at most this long.
export const UNREAD_RETRY_MS = 3_600_000;
const DESCRIPTION_READS = 6, DESCRIPTION_READ_MS = 15_000;
// A paused scan runs again after this long at the earliest.
const PAUSE_MS = 5000;
// One full attempt of the provider client. A call that could not finish would be paid for nothing.
const CLASSIFY_MS = 15_000;
// A scan adds its candidates this many at a time, ahead of the first
// undecided one, so a large primary result is checked in order without being
// stored at once. MAX_CANDIDATES bounds one request's input.
export const MATCH_WINDOW = 1000;
// A scan advances only while someone reads it: a page or count read within
// this long. Live snapshots are not reads. Each task runs one batch.
export const READ_WINDOW_MS = 10_000;
const MAX_CANDIDATES = 200_000;
export const order = (a, b) => Date.parse(b.firstObserved) - Date.parse(a.firstObserved) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const validVersion = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const terminal = (t) => !t || ['succeeded', 'warning', 'failed', 'cancelled'].includes(t.status);

// provider: the JEV client ({available, classify, classifierVersion, readiness}); the worker role
// needs it, the API role never has one. descriptions: reads a posting's description
// (server/descriptions.mjs), needed with a provider. runnerClassifier (API role): returns the
// classifier version the same-build runner publishes in its heartbeat while it
// can execute AI matching, otherwise null. ledger: the shared spend ledger, whose
// owner rows go with the owner's other matching data. batchSize: postings per request, fewer than JEV_MAX_CANDIDATES only in tests.
export function createMatchingService({ db, feed, tasks, config = {}, now = Date.now, provider = null, descriptions = null, ledger = null,
  batchSize = JEV_MAX_CANDIDATES, runnerClassifier, readOnlyProvider = false, ownerAuthority, revisionIsCurrent, taskAdmission, readingPreferences } = {}) {
  if (!db || !feed?.eligibleJobs || !feed?.publicJob || !tasks?.enqueue || !tasks?.get || !tasks?.complete) throw new TypeError('Matching dependencies are required.');
  if (typeof readOnlyProvider !== 'boolean' || (runnerClassifier != null && typeof runnerClassifier !== 'function')) throw new TypeError('Invalid matching role configuration.');
  // Verdicts and scans are keyed by the classifier version. A worker uses its
  // provider's version and executes only scans of it, so fake verdicts never reach
  // a live scan. The API takes the version its runner publishes and keeps the last
  // one seen while the runner is away, so a missed heartbeat replaces no scan.
  if (provider && (!validVersion(provider.classifierVersion) || !readOnlyProvider && typeof descriptions?.read !== 'function')) throw new TypeError('Invalid matching role configuration.');
  let lastRunnerVersion = CLASSIFIER_VERSION;
  function runnerVersion() {
    let value = null;
    try { value = runnerClassifier?.() ?? null; } catch { return null; }
    if (!validVersion(value)) return null;
    lastRunnerVersion = value;
    return value;
  }
  const currentVersion = () => readOnlyProvider ? runnerVersion() ?? lastRunnerVersion : provider?.classifierVersion ?? CLASSIFIER_VERSION;
  // The operator sets the pace only: postings per request belong to the classifier version.
  if (Object.keys(config.matching ?? {}).some((key) => !['workMs', 'lookahead'].includes(key))) throw new TypeError('Invalid matching bounds.');
  const workMs = config.matching?.workMs ?? 60_000;
  // Accepted rows kept checked ahead of what the reader has fetched: one page by default.
  const lookahead = config.matching?.lookahead ?? 12;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > JEV_MAX_CANDIDATES
      || !Number.isInteger(lookahead) || lookahead < 12 || lookahead > 48
      || !Number.isInteger(workMs) || workMs < 1 || workMs > 60_000) throw new TypeError('Invalid matching bounds.');
  db.exec(`CREATE TABLE IF NOT EXISTS justup_match_scans (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, search_id TEXT NOT NULL, revision INTEGER NOT NULL,
    config_hash TEXT NOT NULL, condition_hash TEXT NOT NULL, condition TEXT NOT NULL, classifier TEXT NOT NULL,
    generation TEXT NOT NULL, access_hash TEXT NOT NULL, state TEXT NOT NULL, pause_code TEXT,
    retry_at INTEGER, task_id TEXT, round INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(owner_id,search_id,revision,config_hash,classifier,generation,access_hash)) STRICT;
    CREATE TABLE IF NOT EXISTS justup_match_jobs (
    scan_id TEXT NOT NULL REFERENCES justup_match_scans(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, job_id TEXT NOT NULL, evidence_hash TEXT NOT NULL, cache_key TEXT NOT NULL,
    decision TEXT CHECK(decision IN ('accepted','rejected','insufficient_evidence') OR decision IS NULL),
    PRIMARY KEY(scan_id,position), UNIQUE(scan_id,job_id)) STRICT;
    CREATE TABLE IF NOT EXISTS justup_match_cursors (
    token_hash TEXT PRIMARY KEY, scan_id TEXT NOT NULL REFERENCES justup_match_scans(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS justup_match_cursors_scan ON justup_match_cursors(scan_id);
    CREATE TABLE IF NOT EXISTS justup_match_verdicts (
    cache_key TEXT PRIMARY KEY, classifier TEXT NOT NULL, decision TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS justup_match_verdict_links (
    owner_id TEXT NOT NULL, search_id TEXT NOT NULL,
    cache_key TEXT NOT NULL REFERENCES justup_match_verdicts(cache_key) ON DELETE CASCADE,
    PRIMARY KEY(owner_id,search_id,cache_key)) STRICT;
    CREATE INDEX IF NOT EXISTS justup_match_verdict_links_key ON justup_match_verdict_links(cache_key);`);
  if(!db.prepare('PRAGMA table_info(justup_match_scans)').all().some(c=>c.name==='cohort'))db.exec("ALTER TABLE justup_match_scans ADD COLUMN cohort TEXT NOT NULL DEFAULT 'visible'");
  if(!db.prepare('PRAGMA table_info(justup_match_scans)').all().some(c=>c.name==='membership_hash'))db.exec("ALTER TABLE justup_match_scans ADD COLUMN membership_hash TEXT NOT NULL DEFAULT ''");
  if(!db.prepare('PRAGMA table_info(justup_match_scans)').all().some(c=>c.name==='last_read_at'))db.exec('ALTER TABLE justup_match_scans ADD COLUMN last_read_at INTEGER');
  const watched=scan=>scan.last_read_at!=null&&now()-scan.last_read_at<READ_WINDOW_MS;
  const authority=(owner,locale)=>typeof ownerAuthority==='function'?ownerAuthority(owner,{locale}):null;
  const accessHashFor=(owner,viewer)=>sha({ownerId:owner,access:viewer.access??null});
  function searchLive(scan) {
    if(revisionIsCurrent)return revisionIsCurrent(scan.owner_id,scan.search_id,scan.revision)===true;
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='justup_searches'").get())return false;
    const r=db.prepare('SELECT accepted_json FROM justup_searches WHERE owner_id=? AND id=? AND revision=?').get(scan.owner_id,scan.search_id,scan.revision);
    if(!r?.accepted_json)return false;
    const search=JSON.parse(r.accepted_json),configuration=readingPreferences?.configurationForSearch(scan.owner_id,search)??search.configuration;
    return sha({configuration,cohort:scan.cohort})===scan.config_hash;
  }
  function currentJobs(scan,viewer) { return scan.cohort==='hidden'?(viewer.access?.fullAccess===true?[]:feed.restrictedLatestJobs?.()??[]):feed.eligibleJobs({viewer}); }
  const scanById = (id) => db.prepare('SELECT * FROM justup_match_scans WHERE id=?').get(id);
  const rows = (id) => db.prepare('SELECT * FROM justup_match_jobs WHERE scan_id=? ORDER BY position').all(id);
  const executionAvailable = () => !readOnlyProvider && provider?.available?.() === true && typeof provider.classify === 'function';
  function available() {
    // The API has no provider key. Its trusted same-build runner heartbeat can
    // authorize enqueueing, never execution; missing/stale/failed reads close it.
    if (!readOnlyProvider) return executionAvailable();
    return runnerVersion() != null;
  }
  function deleteScan(scan) {
    if (scan.task_id) tasks.delete(scan.owner_id, scan.task_id);
    db.prepare('DELETE FROM justup_match_scans WHERE id=?').run(scan.id);
  }
  function cleanup() {
    for (const s of db.prepare('SELECT * FROM justup_match_scans WHERE created_at<=?').all(now() - RETENTION)) deleteScan(s);
    db.prepare('DELETE FROM justup_match_cursors WHERE created_at<=?').run(now() - CURSOR_TTL);
    db.prepare('DELETE FROM justup_match_verdicts WHERE expires_at<=?').run(now());
    ledger?.cleanup();
  }
  // Verdicts are shared by everyone whose search has the same condition, and
  // kept while a search links to them. They hold no owner data.
  function dropUnlinkedVerdicts(unlinked) {
    const drop = db.prepare('DELETE FROM justup_match_verdicts WHERE cache_key=?1 AND NOT EXISTS (SELECT 1 FROM justup_match_verdict_links WHERE cache_key=?1)');
    for (const { cache_key } of unlinked) drop.run(cache_key);
  }
  function deleteSearchData(ownerId, searchId) {
    for (const s of db.prepare('SELECT * FROM justup_match_scans WHERE owner_id=? AND search_id=?').all(ownerId, searchId)) deleteScan(s);
    dropUnlinkedVerdicts(db.prepare('DELETE FROM justup_match_verdict_links WHERE owner_id=? AND search_id=? RETURNING cache_key').all(ownerId, searchId));
  }
  function deleteAccountData(ownerId) {
    for (const s of db.prepare('SELECT * FROM justup_match_scans WHERE owner_id=?').all(ownerId)) deleteScan(s);
    dropUnlinkedVerdicts(db.prepare('DELETE FROM justup_match_verdict_links WHERE owner_id=? RETURNING cache_key').all(ownerId));
    ledger?.deleteOwner(ownerId);
  }
  function transferOwner(from,to) {
    // Classification is reusable evidence, never an access grant. The visitor's
    // links move to the account; scans and leases are revoked and every
    // subsequent read still checks current access.
    db.prepare('INSERT OR IGNORE INTO justup_match_verdict_links SELECT ?,search_id,cache_key FROM justup_match_verdict_links WHERE owner_id=?').run(to,from);
    deleteAccountData(from);
  }
  function cacheDecision(scan, row, decision, keepMs = RETENTION) {
    db.prepare(`INSERT INTO justup_match_verdicts VALUES(?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET
      decision=excluded.decision,created_at=excluded.created_at,expires_at=excluded.expires_at`)
      .run(row.cache_key, scan.classifier, decision, now(), now() + keepMs);
    db.prepare('INSERT OR IGNORE INTO justup_match_verdict_links VALUES(?,?,?)').run(scan.owner_id, scan.search_id, row.cache_key);
  }
  function cached(scan, row) {
    const r = db.prepare('SELECT decision FROM justup_match_verdicts WHERE cache_key=? AND classifier=? AND expires_at>?').get(row.cache_key, scan.classifier, now());
    if (r) db.prepare('INSERT OR IGNORE INTO justup_match_verdict_links VALUES(?,?,?)').run(scan.owner_id, scan.search_id, row.cache_key);
    return r?.decision ?? null;
  }
  // Reads the descriptions of the first candidates, in feed order, until they
  // fill one provider request. Returns the plan for it, the candidates that cannot
  // be checked, with the time each stays so, and `retryAt`: when to go on if the
  // host is down or did not let us ask. Candidates not asked for stay undecided.
  async function describe(candidates, condition, signal, alive) {
    const until = now() + DESCRIPTION_READ_MS, ready = [], unchecked = [];
    let plan = null, retryAt = null, next = 0;
    while (next < candidates.length && ready.length < batchSize && retryAt == null && now() < until && alive()) {
      const group = candidates.slice(next, next + Math.min(DESCRIPTION_READS, batchSize - ready.length));
      next += group.length;
      const read = await Promise.all(group.map((c) => descriptions.read(c.job, { until, signal })));
      read.forEach(({ text, error, retryAt: hostReadyAt }, index) => {
        if (error === 'deferred') retryAt = Math.max(retryAt ?? 0, hostReadyAt);
        else if (error) unchecked.push({ row: group[index].row, keepMs: ['unavailable', 'missing'].includes(error) ? UNREAD_RETRY_MS : RETENTION });
        else ready.push({ row: group[index].row, job: { ...group[index].job, bodyText: text } });
      });
      // Nothing came back: the host is likely down, so do not mark the whole list unchecked at once.
      if (read.every(({ error }) => error === 'unavailable')) retryAt = now() + PAUSE_MS;
      plan = planJevBatch(condition, ready.map((c) => c.job), { maxCandidates: batchSize });
      if (plan.selected.length + plan.skipped.length < ready.length) break;
    }
    for (const id of plan?.skipped ?? []) unchecked.push({ row: ready.find((c) => c.job.id === id).row, keepMs: RETENTION });
    return { plan, unchecked, retryAt };
  }
  function addCandidates(scan, candidates, offset) {
    const insert = db.prepare('INSERT INTO justup_match_jobs VALUES(?,?,?,?,?,NULL)');
    for (const [index, j] of candidates.entries()) {
      const evidence = fingerprint(j), key = sha({ conditionHash: scan.condition_hash, evidence, version: scan.classifier });
      insert.run(scan.id, offset + index, j.id, evidence, key);
    }
  }
  // Keep MATCH_WINDOW candidates ahead of the first undecided one. The
  // membership hash fixes `eligible` for the scan's life, so positions agree.
  // One call adds at most one window, so a scan whose verdicts are all stored
  // needs several reads. Returns how many candidates are not in the scan yet.
  function extend(scan, eligible) {
    const inserted = db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE scan_id=?').get(scan.id).n;
    if (inserted >= eligible.length) return 0;
    const frontier = db.prepare('SELECT min(position) AS n FROM justup_match_jobs WHERE scan_id=? AND decision IS NULL').get(scan.id).n ?? inserted;
    const target = Math.min(eligible.length, frontier + MATCH_WINDOW);
    if (target > inserted) tx(db, () => addCandidates(scan, eligible.slice(inserted, target), inserted));
    return eligible.length - Math.max(target, inserted);
  }
  function refresh(scan) {
    const stored = db.prepare(`SELECT j.position,j.cache_key,v.decision FROM justup_match_jobs j JOIN justup_match_verdicts v ON v.cache_key=j.cache_key
      WHERE j.scan_id=? AND j.decision IS NULL AND v.classifier=? AND v.expires_at>?`).all(scan.id, scan.classifier, now());
    if (!stored.length) return;
    const decide = db.prepare('UPDATE justup_match_jobs SET decision=? WHERE scan_id=? AND position=?'), link = db.prepare('INSERT OR IGNORE INTO justup_match_verdict_links VALUES(?,?,?)');
    tx(db, () => { for (const row of stored) { decide.run(row.decision, scan.id, row.position); link.run(scan.owner_id, scan.search_id, row.cache_key); } });
  }
  function readyCount(scan) {
    const pending = db.prepare('SELECT min(position) AS n FROM justup_match_jobs WHERE scan_id=? AND decision IS NULL').get(scan.id).n;
    return db.prepare("SELECT count(*) AS n FROM justup_match_jobs WHERE scan_id=? AND position>=? AND position<? AND decision='accepted'")
      .get(scan.id, scan.delivered, pending ?? Number.MAX_SAFE_INTEGER).n;
  }
  function pendingCount(scan) { return db.prepare('SELECT count(*) AS n FROM justup_match_jobs WHERE scan_id=? AND decision IS NULL').get(scan.id).n; }
  function schedule(scan,locale) {
    const current=authority(scan.owner_id,locale);if(!current)return;
    if (!pendingCount(scan) || scan.cohort==='visible'&&readyCount(scan) >= lookahead || !watched(scan) || !available()) return;
    // Count work cannot overtake unresolved visible work for this search.
    if(scan.cohort==='hidden'&&db.prepare("SELECT 1 FROM justup_match_jobs j JOIN justup_match_scans s ON s.id=j.scan_id WHERE s.owner_id=? AND s.search_id=? AND s.revision=? AND s.cohort='visible' AND j.decision IS NULL LIMIT 1").get(scan.owner_id,scan.search_id,scan.revision))return;
    const previous = scan.task_id ? tasks.get(scan.owner_id, scan.task_id) : null;
    if (!terminal(previous) || (scan.retry_at != null && scan.retry_at > now())) return;
    try {
      taskAdmission?.(scan.owner_id,locale);
      const round = scan.round + 1;
      const task = tasks.enqueue({ ownerId: scan.owner_id, kind: 'ai_match', requestKey: `match:${scan.id}:${round}`, payload: { scanId: scan.id,...(current.processingPolicy?{presentationLocale:current.processingPolicy.locale,policyKey:current.processingPolicy.key}:{}) } });
      db.prepare("UPDATE justup_match_scans SET task_id=?,round=?,state='pending',pause_code=NULL,retry_at=NULL,updated_at=? WHERE id=?")
        .run(task.id, round, now(), scan.id);
    } catch (e) {
      if (e.code !== 'task_limit') throw e;
      db.prepare("UPDATE justup_match_scans SET state='paused',pause_code='task_limit',retry_at=?,updated_at=? WHERE id=?").run(now() + 60_000, now(), scan.id);
    }
  }
  function cursorFor(scanId, position) {
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO justup_match_cursors VALUES(?,?,?,?)').run(sha(token), scanId, position, now());
    db.prepare('DELETE FROM justup_match_cursors WHERE scan_id=? AND token_hash NOT IN (SELECT token_hash FROM justup_match_cursors WHERE scan_id=? ORDER BY created_at DESC,rowid DESC LIMIT 64)').run(scanId, scanId);
    return token;
  }
  function pageInternal({ ownerId, searchId, revision, configuration, jobs, viewer, cursor = null, limit = 12,
    coverage = feed.coverage(), generation = feed.generation() } = {}, hidden=false,snapshot=false) {
    const sessionDeadline = typeof viewer?.expiresAt === 'number' ? viewer.expiresAt : Date.parse(viewer?.expiresAt);
    const suppliedOwner=viewer?.visitor?.id??viewer?.account?.id;
    if (!suppliedOwner || (viewer.expiresAt != null && (!Number.isFinite(sessionDeadline) || sessionDeadline <= now()))) throw err('unauthenticated', 401);
    if (suppliedOwner !== ownerId) throw err('forbidden', 403);
    viewer=authority(ownerId,viewer?.interfaceLocale);if(!viewer)throw err('unauthenticated',401);
    const cohort=hidden?'hidden':'visible';
    if (typeof searchId !== 'string' || !searchId || searchId.length > 128 || !Number.isSafeInteger(revision) || revision < 1
        || !Array.isArray(jobs) || jobs.length > MAX_CANDIDATES || (generation != null && (typeof generation !== 'string' || generation.length > 128))) throw err('invalid_input');
    generation ??= 'unavailable';
    if (!Number.isInteger(limit) || limit < 1 || limit > (snapshot?1000:50)) throw err('invalid_limit');
    let condition;
    try { condition = canonicalCondition(configuration?.residualAi?.condition); } catch { throw err('invalid_input'); }
    const configHash = sha({configuration,cohort}), conditionHash = sha(condition), accessHash = accessHashFor(ownerId,viewer), version = currentVersion();
    tidy(cleanup);
    const currentPool=new Map((hidden?(viewer.access?.fullAccess===true?[]:feed.restrictedLatestJobs?.()??[]):feed.eligibleJobs({viewer})).map(j=>[j.id,j]));
    const eligible=jobs.filter(j=>currentPool.has(j.id)&&fingerprint(currentPool.get(j.id))===fingerprint(j)).sort(order);
    if (new Set(eligible.map(j=>j.id)).size !== eligible.length) throw err('invalid_input');
    const membershipHash=sha(eligible.map(j=>[j.id,fingerprint(j)]));
    let scan, position = 0,createdScan=false;
    if (cursor != null) {
      if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(cursor)) throw err('invalid_cursor');
      const c = db.prepare('SELECT * FROM justup_match_cursors WHERE token_hash=?').get(sha(cursor));
      scan = c ? scanById(c.scan_id) : null;
      if (!scan || scan.owner_id !== ownerId || scan.search_id !== searchId || scan.revision !== revision
          || scan.config_hash !== configHash || scan.condition_hash !== conditionHash || scan.classifier !== version
          || scan.generation !== generation || scan.access_hash !== accessHash || !coverage.stale&&scan.membership_hash!==membershipHash || c.created_at > now()
          || now() - c.created_at >= CURSOR_TTL) throw err('stale_cursor', 409);
      position = c.position;
    } else {
      // Old revisions cannot continue background spending after the first read of
      // a replacement revision. Cached exact decisions remain reusable.
      for (const s of db.prepare('SELECT * FROM justup_match_scans WHERE owner_id=? AND search_id=? AND (revision<>? OR generation<>? OR classifier<>? OR access_hash<>?)').all(ownerId, searchId, revision, generation, version,accessHash)) deleteScan(s);
      scan = db.prepare('SELECT * FROM justup_match_scans WHERE owner_id=? AND search_id=? AND revision=? AND config_hash=? AND classifier=? AND generation=? AND access_hash=?')
        .get(ownerId, searchId, revision, configHash, version, generation, accessHash);
      if(scan&&!coverage.stale&&scan.membership_hash!==membershipHash){deleteScan(scan);scan=null;}
      if (!scan) {
        createdScan=true;
        if (db.prepare('SELECT count(*) AS n FROM justup_match_scans').get().n >= 96
            || db.prepare('SELECT count(*) AS n FROM justup_match_scans WHERE owner_id=?').get(ownerId).n >= 16) throw err('task_limit', 429);
        const id = randomUUID();
        // Defend the module boundary again: supplied primary candidates may only
        // narrow the current eligible feed, never reintroduce hidden records.
        tx(db, () => {
          // Creating a scan counts as a read, so a scan a live snapshot creates gets its first task.
          db.prepare('INSERT INTO justup_match_scans(id,owner_id,search_id,revision,config_hash,condition_hash,condition,classifier,generation,access_hash,state,pause_code,retry_at,task_id,round,delivered,created_at,updated_at,cohort,membership_hash,last_read_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, ownerId, searchId, revision, configHash, conditionHash, condition, version, generation, accessHash, 'pending', null, null, null, 0, 0, now(), now(),cohort,membershipHash,now());
          addCandidates(scanById(id), eligible.slice(0, MATCH_WINDOW), 0);
        });
        scan = scanById(id);
      }
    }
    if(!searchLive(scan))throw err('revision_conflict',409);
    if(!snapshot){db.prepare('UPDATE justup_match_scans SET last_read_at=? WHERE id=?').run(now(),scan.id);scan=scanById(scan.id);}
    const outside = extend(scan, eligible);
    refresh(scan);
    if(hidden) {
      const current=new Map(currentJobs(scan,viewer).map(j=>[j.id,j]));
      const accepted=rows(scan.id).filter(r=>r.decision==='accepted'&&current.has(r.job_id)&&fingerprint(current.get(r.job_id))===r.evidence_hash).length;
      const unresolved=outside>0||rows(scan.id).some(r=>r.decision==null||r.decision==='insufficient_evidence');
      if(!coverage.stale&&(!snapshot||createdScan))schedule(scan,viewer.interfaceLocale);
      return coverage.stale?{status:'unavailable',count:null}:!unresolved?{status:'exact',count:accepted}:accepted?{status:'lower_bound',count:accepted}:rows(scan.id).every(r=>r.decision==null)?{status:available()?'pending':'unavailable',count:null}:{status:'lower_bound',count:0};
    }
    const current = new Map(feed.eligibleJobs({ viewer }).map((j) => [j.id, j]));
    const supplied = new Map(jobs.map((j) => [j.id, j]));
    const matchingJob = (row) => {
      const job = current.get(row.job_id), primary = supplied.get(row.job_id);
      return job && primary && fingerprint(job) === row.evidence_hash && fingerprint(primary) === row.evidence_hash ? job : null;
    };
    const items = []; let next = position;
    for (const row of rows(scan.id)) {
      if (row.position < position) continue;
      if (row.decision == null) break;
      next = row.position + 1;
      const job = row.decision === 'accepted' ? matchingJob(row) : null;
      if (job) items.push(feed.publicJob(job));
      if (items.length >= limit) break;
    }
    if(!snapshot)db.prepare('UPDATE justup_match_scans SET delivered=max(delivered,?),updated_at=? WHERE id=?').run(next, now(), scan.id);
    scan = scanById(scan.id);
    if (!coverage.stale&&(!snapshot||createdScan)) schedule(scan,viewer.interfaceLocale);
    scan = scanById(scan.id);
    const all = rows(scan.id), remaining = all.filter((r) => r.position >= next), pending = outside > 0 || remaining.some((r) => r.decision == null);
    // A capped snapshot can have more confirmed rows to deliver even when the
    // visible scan is settled. Hidden or replaced evidence never affects this.
    const settledStatus = () => all.some(row => row.decision === 'insufficient_evidence' && matchingJob(row))
      ? 'insufficient_evidence' : 'complete';
    let state, status, retryAfterMs = null;
    if (coverage.stale) { state = 'paused'; status = 'import_unavailable'; retryAfterMs = 5000; }
    else if (!remaining.length && !outside) { state = 'exhausted'; status = settledStatus(); }
    // Every candidate in the scan is settled, and the next read adds more.
    else if (!remaining.length) { state = 'pending'; status = 'matching'; retryAfterMs = 1000; }
    else if (!pending || remaining[0].decision != null) { state = 'open'; status = snapshot && !pending ? settledStatus() : 'matching'; }
    else if (!available()) { state = 'paused'; status = 'dependency_unavailable'; retryAfterMs = 5000; }
    else if (scan.state === 'paused' && scan.retry_at > now()) { state = 'paused'; status = scan.pause_code; retryAfterMs = scan.retry_at - now(); }
    else { state = 'pending'; status = 'matching'; retryAfterMs = 1000; }
    return { searchId, revision, asOf: new Date(now()).toISOString(), items,
      continuation: { cursor: snapshot||state === 'exhausted' ? null : cursorFor(scan.id, next), state, retryAfterMs }, ai: { status }, coverage };
  }
  function taskLive(task) {
    const actual = tasks.get(task.ownerId, task.id);
    return actual?.kind === 'ai_match' && actual.status === 'running' && actual.leaseToken === task.leaseToken && actual.leaseUntil > now();
  }
  async function runTask(task, { signal } = {}) {
    if (task?.kind !== 'ai_match' || typeof task.payload?.scanId !== 'string') return { status: 'failed', errorCode: 'invalid_output', output: null };
    const scan = scanById(task.payload.scanId);
    if (!scan || scan.owner_id !== task.ownerId || scan.task_id !== task.id || !taskLive(task)) return { status: 'failed', errorCode: 'revision_conflict', output: null };
    const version = currentVersion(), ownVersion = scan.classifier === version;
    let pause = null, resumeAt = 0, batches = 0, evaluated = 0, cacheHits = 0, insufficient = 0;
    const started = now(), usage = { inputTokens: 0, outputTokens: 0, costNanodollars: 0, attempts: 0, ambiguousAttempts: 0 };
    const admitted=()=>{const viewer=authority(scan.owner_id,task.payload.presentationLocale);return viewer&&(!viewer.processingPolicy||viewer.processingPolicy.key===task.payload.policyKey);};
    const interrupted=()=>({status:'failed',errorCode:admitted()?'task_interrupted':'processing_unavailable',output:null});
    const alive = () => { const viewer=authority(scan.owner_id,task.payload.presentationLocale);return admitted()&& !signal?.aborted&&(feed.generation()??'unavailable')===scan.generation&&!feed.coverage().stale&&viewer&&accessHashFor(scan.owner_id,viewer)===scan.access_hash&&searchLive(scan)&&taskLive(task)&&scanById(scan.id)?.task_id===task.id; };
    const viewer = authority(scan.owner_id, task.payload.presentationLocale);
    const subject = viewer?.visitor ? { scope: 'visitor', id: scan.owner_id } : { scope: 'account', id: scan.owner_id };
    while (alive() && now() - started < workMs && batches < 1 && watched(scanById(scan.id))) {
      if ((feed.generation() ?? 'unavailable') !== scan.generation || feed.coverage().stale) { pause = 'import_unavailable'; break; }
      if (!ownVersion || !executionAvailable()) {
        const reason = readOnlyProvider ? null : provider?.readiness?.().reason;
        pause = ['budget_exhausted', 'budget_halted'].includes(reason) ? reason : 'dependency_unavailable'; break;
      }
      const pending = rows(scan.id).filter((r) => r.decision == null);
      if (!pending.length || scan.cohort==='visible'&&readyCount(scanById(scan.id)) >= lookahead) break;
      if(scan.cohort==='hidden'&&db.prepare("SELECT 1 FROM justup_match_jobs j JOIN justup_match_scans s ON s.id=j.scan_id WHERE s.owner_id=? AND s.search_id=? AND s.revision=? AND s.cohort='visible' AND j.decision IS NULL LIMIT 1").get(scan.owner_id,scan.search_id,scan.revision))break;
      const current = new Map(currentJobs(scan,authority(scan.owner_id,task.payload.presentationLocale)).map((j) => [j.id, j]));
      const candidates = [];
      // Resolve replaced postings and cache hits without reading a description.
      tx(db, () => {
        if (!alive()) return;
        for (const row of pending) {
          const j = current.get(row.job_id), hit = cached(scan, row);
          if (j&&fingerprint(j)===row.evidence_hash&&hit) {
            db.prepare('UPDATE justup_match_jobs SET decision=? WHERE scan_id=? AND position=?').run(hit, scan.id, row.position); cacheHits++;
          } else if (!j || fingerprint(j) !== row.evidence_hash || !listingEligible(j)) {
            db.prepare("UPDATE justup_match_jobs SET decision='insufficient_evidence' WHERE scan_id=? AND position=?").run(scan.id, row.position);
            insufficient++;
          } else candidates.push({ row, job: j });
        }
      });
      if (!candidates.length) break;
      const { plan, unchecked, retryAt } = await describe(candidates, scan.condition, signal, alive);
      if (!alive()) return interrupted();
      if (unchecked.length) tx(db, () => {
        if (!alive()) return;
        for (const { row, keepMs } of unchecked) {
          cacheDecision(scan, row, 'insufficient_evidence', keepMs);
          insufficient += db.prepare("UPDATE justup_match_jobs SET decision='insufficient_evidence' WHERE scan_id=? AND position=? AND decision IS NULL").run(scan.id, row.position).changes;
        }
      });
      if (!plan?.selected.length) {
        if (retryAt == null) continue;
        pause = 'dependency_unavailable'; resumeAt = retryAt; break;
      }
      // The texts are kept in memory, so the next task can use them at once.
      if (workMs - (now() - started) < Math.min(CLASSIFY_MS, workMs / 2)) break;
      let result;
      try {
        const controller = new AbortController(), abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        let timer;
        try {
          const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
            controller.abort(); reject(err('provider_timeout'));
          }, Math.max(1, workMs - (now() - started))); });
          result = await Promise.race([provider.classify({ subject, condition: scan.condition,
            jobs: plan.selected.map((j) => j.job), signal: controller.signal }), deadline]);
        } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
        const expected = new Set(plan.selected.map((j) => j.id));
        if (!Array.isArray(result?.decisions) || result.decisions.length !== expected.size
            || result.decisions.some((d) => !expected.delete(d.id) || !['accepted', 'rejected', 'insufficient_evidence'].includes(d.decision)) || expected.size) throw err('invalid_response');
      } catch (e) {
        usage.attempts += e.attempts ?? 0; usage.ambiguousAttempts += e.ambiguousAttempts ?? 0;
        pause = ['budget_exhausted', 'budget_halted', 'budget_unavailable', 'usage_overrun', 'dependency_unavailable'].includes(e.code) ? e.code : 'provider_unavailable'; break;
      }
      if (!alive()) return interrupted();
      tx(db, () => {
        if (!alive()) return;
        for (const d of result.decisions) {
          const c = candidates.find((x) => x.job.id === d.id);
          cacheDecision(scan, c.row, d.decision);
          db.prepare('UPDATE justup_match_jobs SET decision=? WHERE scan_id=? AND cache_key=? AND decision IS NULL').run(d.decision, scan.id, c.row.cache_key);
        }
      });
      batches++; evaluated += result.decisions.length;
      for (const key of ['inputTokens', 'outputTokens']) usage[key] += result.usage?.[key] ?? 0;
      for (const key of ['costNanodollars', 'attempts', 'ambiguousAttempts']) usage[key] += result[key] ?? 0;
      // The rest of the list waits as long as the host does.
      if (retryAt != null && retryAt - now() > PAUSE_MS) { pause = 'dependency_unavailable'; resumeAt = retryAt; }
    }
    if (!alive()) return interrupted();
    const output = { schemaVersion: 1, classifierVersion: version, batches, evaluated, cacheHits, insufficient,
      ...usage, latencyMs: Math.max(0, now() - started), pause };
    return tx(db, () => {
      if (!alive()) return interrupted();
      const status = pause ? 'warning' : 'succeeded';
      db.prepare('UPDATE justup_match_scans SET state=?,pause_code=?,retry_at=?,updated_at=? WHERE id=?')
        .run(pause ? 'paused' : 'pending', pause, pause ? Math.max(resumeAt, now() + (pause === 'budget_exhausted' ? 60_000 : PAUSE_MS)) : null, now(), scan.id);
      // Bound persistent decisions independently of queue and snapshot sizes.
      db.prepare('DELETE FROM justup_match_verdicts WHERE cache_key NOT IN (SELECT cache_key FROM justup_match_verdicts ORDER BY created_at DESC,rowid DESC LIMIT 32768)').run();
      if (!tasks.complete(task.id, task.leaseToken, { status, output })) throw err('revision_conflict', 409);
      return { status, output, committed: true };
    });
  }
  /** What a live snapshot of this search depends on here: it changes with every added candidate, decision and pause. */
  const progress = (ownerId, searchId) => ({ available: available(), scans: db.prepare(`SELECT id,state,pause_code,retry_at,
    (SELECT count(*) FROM justup_match_jobs j WHERE j.scan_id=s.id) AS candidates,
    (SELECT count(*) FROM justup_match_jobs j WHERE j.scan_id=s.id AND j.decision IS NULL) AS undecided
    FROM justup_match_scans s WHERE owner_id=? AND search_id=? ORDER BY id`).all(ownerId, searchId) });
  /** Which of these postings have an accepted verdict for their current title and company. It starts no check. */
  function acceptedIds(condition, ids) {
    const conditionHash = sha(canonicalCondition(condition)), version = currentVersion();
    const accepted = db.prepare("SELECT 1 FROM justup_match_verdicts WHERE cache_key=? AND classifier=? AND decision='accepted' AND expires_at>?");
    return new Set(db.prepare('SELECT id,data_json FROM justup_jobs WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids))
      .filter((row) => accepted.get(sha({ conditionHash, evidence: fingerprint(JSON.parse(row.data_json)), version }), version, now()))
      .map((row) => row.id));
  }
  const page=args=>pageInternal(args);
  const hiddenCount=args=>pageInternal({...args,cursor:null},true);
  return { name:'matching', available, page, hiddenCount, progress, acceptedIds, snapshot:args=>pageInternal({...args,cursor:null,limit:96},false,true),snapshotHiddenCount:args=>pageInternal(args,true,true),runTask,transferOwner, deleteSearchData, deleteAccountData, cleanup,
    capabilities: () => ({ aiMatching: available() }), readiness: () => {
      const ready = available();
      return { ...provider?.readiness?.(), available: ready, reason: ready ? null : 'dependency_unavailable',
        role: readOnlyProvider ? 'queue' : 'worker', executionAvailable: executionAvailable() };
    },
    taskResult: () => undefined };
}
