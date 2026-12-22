// The AI filter: stored verdicts joined to the ordinary search query decide what
// a page shows, and one small work row per search schedules the next checks.
// Read when changing how postings are checked, delivered or kept.
import { createHash, randomUUID } from 'node:crypto';
import { canonicalCondition, CLASSIFIER_VERSION, planJevBatch } from './jev.mjs';
import { conditions } from './job-search.mjs';
import { DAY_MS, SOURCE_WINDOW_MS, transaction } from './store.mjs';

const RETENTION_MS = 7 * DAY_MS;
/** Verdicts kept in total; those closest to their expiry go first. */
export const MAX_VERDICTS = 131_072;
/**
 * Checks run only while someone reads the search: a page or count read within
 * this long. A live snapshot counts as a read once after each sweep.
 */
export const READ_WINDOW_MS = 10_000;
const DECISIONS = ['accepted', 'rejected', 'insufficient_evidence'];
// The runner's reasons for stopping a task that has only lost its lease.
const LEASE_LOST = ['revision_conflict', 'task_interrupted'];
const err = (code, status = 400) => Object.assign(new Error('Matching request could not finish.'), { code, status });
const failed = (errorCode) => ({ status: 'failed', errorCode, output: null });
const validVersion = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const terminal = (t) => !t || ['succeeded', 'warning', 'failed', 'cancelled'].includes(t.status);

// A posting is undecided until a verdict exists for its current evidence.
// `ifnull` also keeps the join an outer one, so the feed is always walked in order.
const DECISION = "ifnull(v.decision,'undecided')";
const STATES = {
  shown: `f.evidence_key IS NOT NULL AND ${DECISION} IN ('undecided','accepted')`,
  accepted: `${DECISION}='accepted'`,
  undecided: `f.evidence_key IS NOT NULL AND ${DECISION}='undecided'`,
  decided: `${DECISION}<>'undecided'`,
  lacking: `(f.evidence_key IS NULL OR ${DECISION}='insufficient_evidence')`,
};

// provider: the JEV client ({available, classify, classifierVersion, readiness}); the worker role
// needs it, the API role never has one. runnerClassifier (API role): returns the
// classifier version the same-build runner publishes in its heartbeat while it
// can execute AI matching, otherwise null. ledger: the shared spend ledger, whose
// owner rows go with the owner's other matching data. batchSize: postings per request, below 24 only in tests.
export function createMatchingService({ db, feed, tasks, config = {}, now = Date.now, provider = null, ledger = null,
  batchSize = 24, runnerClassifier, readOnlyProvider = false, ownerAuthority, taskAdmission, readingPreferences } = {}) {
  if (!db || !feed?.coverage || !feed?.publicJob || !tasks?.enqueue || !tasks?.get || !tasks?.complete) throw new TypeError('Matching dependencies are required.');
  if (typeof readOnlyProvider !== 'boolean' || (runnerClassifier != null && typeof runnerClassifier !== 'function')) throw new TypeError('Invalid matching role configuration.');
  // Verdicts are keyed by the classifier version. A worker uses its provider's
  // version and executes only work of it, so fake verdicts never reach a live
  // search. The API takes the version its runner publishes and keeps the last
  // one seen while the runner is away, so a missed heartbeat hides no verdict.
  if (provider && !validVersion(provider.classifierVersion)) throw new TypeError('Invalid matching role configuration.');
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
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 24
      || !Number.isInteger(lookahead) || lookahead < 12 || lookahead > 48
      || !Number.isInteger(workMs) || workMs < 1 || workMs > 60_000) throw new TypeError('Invalid matching bounds.');
  db.exec(`
    -- condition_key: hash of the canonical condition and the classifier version. No owner here.
    CREATE TABLE IF NOT EXISTS justup_match_verdicts (
      condition_key TEXT NOT NULL, job_id TEXT NOT NULL, evidence_key TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('accepted','rejected','insufficient_evidence')),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (condition_key, job_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_match_verdicts_expiry ON justup_match_verdicts(expires_at);
    -- Which searches use a condition. Verdicts of a condition without a link are deleted.
    CREATE TABLE IF NOT EXISTS justup_match_links (
      owner_id TEXT NOT NULL, search_id TEXT NOT NULL, condition_key TEXT NOT NULL, used_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, search_id, condition_key)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS justup_match_links_condition ON justup_match_links(condition_key);
    -- Scheduling only. Losing a row costs nothing but a restart from the newest posting.
    CREATE TABLE IF NOT EXISTS justup_match_work (
      owner_id TEXT NOT NULL, search_id TEXT NOT NULL, cohort TEXT NOT NULL CHECK (cohort IN ('visible','hidden')),
      revision INTEGER NOT NULL, condition_key TEXT NOT NULL,
      generation TEXT NOT NULL, -- the sweep last read
      delivered_at INTEGER, delivered_id TEXT, -- the lowest row the reader has fetched
      read_at INTEGER NOT NULL, task_id TEXT, pause_code TEXT, retry_at INTEGER, updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, search_id, cohort)
    ) STRICT, WITHOUT ROWID;`);
  const tx = (work) => db.isTransaction ? work() : transaction(db, work);
  const authority = (owner, locale) => typeof ownerAuthority === 'function' ? ownerAuthority(owner, { locale }) : null;
  const executionAvailable = () => !readOnlyProvider && provider?.available?.() === true && typeof provider.classify === 'function';
  // The API has no provider key. Its trusted same-build runner heartbeat can
  // authorize enqueueing, never execution; missing/stale/failed reads close it.
  const available = () => readOnlyProvider ? runnerVersion() != null : executionAvailable();

  // The accepted search as it is now, or null without an AI condition.
  function acceptedSearch(ownerId, searchId) {
    const row = db.prepare('SELECT revision,accepted_json FROM justup_searches WHERE owner_id=? AND id=?').get(ownerId, searchId);
    if (!row?.accepted_json) return null;
    const search = JSON.parse(row.accepted_json);
    const { filters, residualAi } = readingPreferences?.configurationForSearch(ownerId, search) ?? search.configuration;
    if (!residualAi) return null;
    const condition = canonicalCondition(residualAi.condition);
    const conditionKey = createHash('sha256').update(JSON.stringify([condition, currentVersion()])).digest('hex');
    return { ownerId, searchId, revision: row.revision, condition, conditionKey, match: conditions(db, filters) };
  }
  // First-observation bounds of the postings this reader sees, or of the newest
  // two days, which are only counted for a reader without full access.
  function bounds(viewer, cohort) {
    const at = now(), limited = viewer.access?.fullAccess !== true;
    return cohort === 'hidden' ? { lower: at - 2 * DAY_MS + 1, upper: at } : { lower: at - SOURCE_WINDOW_MS, upper: at - (limited ? 2 * DAY_MS : 0) };
  }
  // The postings of a search in one state, from `lower` through `upper`, below
  // the row `after` and above the row `before` when given ({first, id}).
  function matching(search, { lower, upper }, { state, after = null, before = null }) {
    const values = [search.conditionKey, now(), Math.max(lower, before?.first ?? lower), Math.min(upper, after?.first ?? upper)];
    let sql = `FROM justup_job_feed f LEFT JOIN justup_match_verdicts v ON v.condition_key=? AND v.job_id=f.id AND v.evidence_key=f.evidence_key AND v.expires_at>?
      WHERE f.first_seen_at>=? AND f.first_seen_at<=?`;
    if (after) { sql += ' AND (f.first_seen_at<? OR f.id>?)'; values.push(after.first, after.id); }
    if (before) { sql += ' AND (f.first_seen_at>? OR f.id<?)'; values.push(before.first, before.id); }
    return { sql: `${sql}${search.match.sql} AND ${STATES[state]}`, values: [...values, ...search.match.values] };
  }
  function count(search, range, options) {
    const { sql, values } = matching(search, range, options);
    return db.prepare(`SELECT count(*) AS n ${sql}`).get(...values).n;
  }
  // Newest first, at most `limit`.
  function rows(search, range, { limit = -1, ...options }) {
    const { sql, values } = matching(search, range, options);
    return db.prepare(`SELECT f.first_seen_at AS first,f.id ${sql} ORDER BY f.first_seen_at DESC,f.id LIMIT ?`).all(...values, limit);
  }
  const some = (search, range, state) => rows(search, range, { state, limit: 1 }).length > 0;
  // The same rows with their postings, read in one statement so that a sweep in
  // another process cannot come between a verdict and the text it judged.
  function postings(search, range, { limit, ...options }) {
    const { sql, values } = matching(search, range, options);
    return db.prepare(`SELECT p.*,j.company_id,j.data_json,j.body_text,j.evidence_hash FROM
        (SELECT f.first_seen_at AS first,f.id,f.evidence_key,${DECISION} AS decision ${sql} ORDER BY f.first_seen_at DESC,f.id LIMIT ?) p
      CROSS JOIN justup_jobs j INDEXED BY sqlite_autoindex_justup_jobs_1 ON j.id=p.id ORDER BY p.first DESC,p.id`).all(...values, limit)
      .map(({ company_id, data_json, body_text, evidence_hash, ...row }) => ({ ...row,
        job: { ...JSON.parse(data_json), companyId: feed.canonicalCompanyId?.(company_id) ?? company_id, bodyText: body_text, evidenceHash: evidence_hash } }));
  }

  const workRow = (ownerId, searchId, cohort) => db.prepare('SELECT * FROM justup_match_work WHERE owner_id=? AND search_id=? AND cohort=?').get(ownerId, searchId, cohort) ?? null;
  const watched = (work) => now() - work.read_at < READ_WINDOW_MS;
  // A running check is paid for: it goes on, and its verdicts stay useful to the condition.
  function dropPendingTask(work) {
    if (work.task_id && tasks.get(work.owner_id, work.task_id)?.status === 'pending') tasks.delete(work.owner_id, work.task_id);
  }
  // Record a read and the lowest row it fetched. A live snapshot is a read only
  // when a sweep has ended since the last one.
  function touch(search, cohort, { snapshot, last = null }) {
    const at = now(), generation = feed.generation() ?? 'unavailable', key = [search.ownerId, search.searchId, cohort];
    let work = workRow(...key);
    if (work && (work.revision !== search.revision || work.condition_key !== search.conditionKey)) {
      dropPendingTask(work);
      db.prepare('DELETE FROM justup_match_work WHERE owner_id=? AND search_id=? AND cohort=?').run(...key);
      work = null;
    }
    if (work && snapshot && work.generation === generation) return work;
    db.prepare('INSERT INTO justup_match_links VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET used_at=excluded.used_at').run(search.ownerId, search.searchId, search.conditionKey, at);
    if (!work) db.prepare('INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_key,generation,read_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(...key, search.revision, search.conditionKey, generation, at, at);
    const further = last && !snapshot && (work?.delivered_at == null || last.first < work.delivered_at || last.first === work.delivered_at && last.id > work.delivered_id);
    db.prepare(`UPDATE justup_match_work SET generation=?,read_at=?,updated_at=?${further ? ',delivered_at=?,delivered_id=?' : ''} WHERE owner_id=? AND search_id=? AND cohort=?`)
      .run(generation, at, at, ...(further ? [last.first, last.id] : []), ...key);
    return workRow(...key);
  }
  // The newest undecided postings to check now. The visible part stops once
  // `lookahead` accepted rows lie below the last one fetched; the hidden count
  // needs every posting, after the visible part has none left.
  function nextChecks(search, work, viewer, limit) {
    const range = bounds(viewer, work.cohort);
    if (work.cohort === 'hidden') {
      if (viewer.access?.fullAccess === true || some(search, bounds(viewer, 'visible'), 'undecided')) return [];
      return postings(search, range, { state: 'undecided', limit });
    }
    const after = work.delivered_at == null ? null : { first: work.delivered_at, id: work.delivered_id };
    const ahead = rows(search, range, { state: 'accepted', after, limit: lookahead });
    return postings(search, range, { state: 'undecided', before: ahead[lookahead - 1], limit });
  }
  function schedule(search, work, viewer) {
    if (!watched(work) || work.retry_at > now() || !available() || !terminal(work.task_id ? tasks.get(work.owner_id, work.task_id) : null)
        || !nextChecks(search, work, viewer, 1).length) return;
    const set = (taskId, pauseCode, retryAt) => db.prepare('UPDATE justup_match_work SET task_id=?,pause_code=?,retry_at=?,updated_at=? WHERE owner_id=? AND search_id=? AND cohort=?')
      .run(taskId, pauseCode, retryAt, now(), work.owner_id, work.search_id, work.cohort);
    try {
      taskAdmission?.(work.owner_id, viewer.interfaceLocale);
      const task = tasks.enqueue({ ownerId: work.owner_id, kind: 'ai_match', requestKey: `match:${randomUUID()}`, payload: { searchId: work.search_id, cohort: work.cohort,
        ...(viewer.processingPolicy ? { presentationLocale: viewer.processingPolicy.locale, policyKey: viewer.processingPolicy.key } : {}) } });
      set(task.id, null, null);
    } catch (error) {
      if (error.code !== 'task_limit') throw error;
      set(null, 'task_limit', now() + 60_000);
    }
  }
  // Record the read and queue the next check; returns the work row after both.
  function readWork(search, cohort, viewer, options) {
    return tx(() => {
      schedule(search, touch(search, cohort, options), viewer);
      return workRow(search.ownerId, search.searchId, cohort);
    });
  }

  // The current reader and search behind one read, or the refusal of it.
  function admit({ ownerId, searchId, revision, viewer } = {}) {
    const deadline = typeof viewer?.expiresAt === 'number' ? viewer.expiresAt : Date.parse(viewer?.expiresAt);
    const supplied = viewer?.visitor?.id ?? viewer?.account?.id;
    if (!supplied || (viewer.expiresAt != null && !(deadline > now()))) throw err('unauthenticated', 401);
    if (supplied !== ownerId) throw err('forbidden', 403);
    const current = authority(ownerId, viewer.interfaceLocale);
    if (!current) throw err('unauthenticated', 401);
    const search = acceptedSearch(ownerId, searchId);
    if (!search || search.revision !== revision) throw err('revision_conflict', 409);
    return { viewer: current, search };
  }
  /**
   * Accepted postings in feed order after `position` ({first, id}), up to the
   * first undecided one. An empty page returns the position it was given.
   */
  function page({ position = null, limit = 12, snapshot = false, ...request }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > (snapshot ? 96 : 50)) throw err('invalid_limit');
    const { viewer, search } = admit(request), coverage = feed.coverage(), range = bounds(viewer, 'visible');
    const envelope = { searchId: search.searchId, revision: search.revision, asOf: new Date(now()).toISOString(), coverage };
    if (coverage.stale) return { ...envelope, items: [], continuation: { position, state: 'paused', retryAfterMs: 5000 }, ai: { status: 'import_unavailable' },
      ...(snapshot ? { reconciliation: { complete: false, retainedItemIds: [] } } : {}) };
    cleanup();
    // One row more than the page says whether it is the last.
    const found = postings(search, range, { state: 'shown', after: position, limit: limit + 1 });
    const undecided = found.findIndex((row) => row.decision === 'undecided');
    const served = found.slice(0, undecided < 0 ? limit : Math.min(limit, undecided)), last = served.at(-1) ?? null;
    const work = readWork(search, 'visible', viewer, { snapshot, last });
    // Undecided postings can also lie above this page.
    const settled = () => some(search, range, 'undecided') ? 'matching' : some(search, range, 'lacking') ? 'insufficient_evidence' : 'complete';
    let state = 'pending', retryAfterMs = 1000, status = 'matching';
    if (served.length === limit && found.length > limit) { state = 'open'; retryAfterMs = null; status = settled(); }
    else if (undecided < 0) { state = 'exhausted'; retryAfterMs = null; status = settled(); }
    else if (!available()) { state = 'paused'; retryAfterMs = 5000; status = 'dependency_unavailable'; }
    else if (work.retry_at > now()) { state = 'paused'; retryAfterMs = work.retry_at - now(); status = work.pause_code; }
    return { ...envelope, items: served.map(({ job }) => feed.publicJob(job)), ai: { status },
      continuation: { position: state === 'exhausted' ? null : last ? { first: last.first, id: last.id } : position, state, retryAfterMs },
      ...(snapshot ? { reconciliation: { complete: true, retainedItemIds: rows(search, range, { state: 'accepted' }).map((row) => row.id) } } : {}) };
  }
  /** How many accepted postings of the newest two days a reader without full access is not shown. */
  function hiddenCount({ snapshot = false, ...request }) {
    const { viewer, search } = admit(request), range = bounds(viewer, 'hidden');
    if (feed.coverage().stale) return { status: 'unavailable', count: null };
    if (viewer.access?.fullAccess === true) return { status: 'exact', count: 0 };
    readWork(search, 'hidden', viewer, { snapshot });
    const [undecided = null] = rows(search, range, { state: 'undecided', limit: 1 });
    const accepted = count(search, range, { state: 'accepted', before: undecided });
    if (!undecided && !some(search, range, 'lacking')) return { status: 'exact', count: accepted };
    if (undecided && !some(search, range, 'decided')) return { status: available() ? 'pending' : 'unavailable', count: null };
    return { status: 'lower_bound', count: accepted };
  }

  // Keep verdicts for the evidence that was judged. They belong to a condition,
  // so only the search's link to it is needed, never a lease or the revision.
  function saveVerdicts(search, verdicts) {
    return tx(() => {
      if (!db.prepare('SELECT 1 FROM justup_match_links WHERE owner_id=? AND search_id=? AND condition_key=?').get(search.ownerId, search.searchId, search.conditionKey)) return 0;
      const at = now(), save = db.prepare(`INSERT INTO justup_match_verdicts VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET
        evidence_key=excluded.evidence_key,decision=excluded.decision,created_at=excluded.created_at,expires_at=excluded.expires_at`);
      for (const { id, evidenceKey, decision } of verdicts) save.run(search.conditionKey, id, evidenceKey, decision, at, at + RETENTION_MS);
      db.prepare(`DELETE FROM justup_match_verdicts WHERE (condition_key,job_id) IN
        (SELECT condition_key,job_id FROM justup_match_verdicts ORDER BY expires_at DESC LIMIT -1 OFFSET ?)`).run(MAX_VERDICTS);
      return verdicts.length;
    });
  }
  // One provider request within what is left of `workMs`. A lost lease does not
  // cancel it: it is paid for, and its verdicts are kept.
  async function classify(request, remainingMs, signal) {
    const controller = new AbortController(), abort = () => { if (!LEASE_LOST.includes(signal.reason?.code)) controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    let timer;
    try {
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(err('provider_timeout')); }, Math.max(1, remainingMs)); });
      const result = await Promise.race([provider.classify({ ...request, signal: controller.signal }), deadline]);
      const expected = new Set(request.jobs.map((job) => job.id));
      if (!Array.isArray(result?.decisions) || result.decisions.length !== expected.size
          || result.decisions.some((d) => !expected.delete(d.id) || !DECISIONS.includes(d.decision))) throw err('invalid_response');
      return result;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  function taskLive(task) {
    const actual = tasks.get(task.ownerId, task.id);
    return actual?.kind === 'ai_match' && actual.status === 'running' && actual.leaseToken === task.leaseToken && actual.leaseUntil > now();
  }
  /** One task makes at most one provider request, for the newest undecided postings. */
  async function runTask(task, { signal } = {}) {
    const { searchId, cohort, presentationLocale, policyKey } = task?.payload ?? {}, { ownerId } = task ?? {};
    if (task?.kind !== 'ai_match' || typeof searchId !== 'string' || !['visible', 'hidden'].includes(cohort)) return failed('invalid_output');
    // The work this task still stands for, and the owner while it may be processed.
    const ownWork = () => { const work = workRow(ownerId, searchId, cohort); return work?.task_id === task.id ? work : null; };
    const admitted = () => { const viewer = authority(ownerId, presentationLocale); return viewer && (!viewer.processingPolicy || viewer.processingPolicy.key === policyKey) ? viewer : null; };
    if (!ownWork() || !taskLive(task)) return failed('revision_conflict');
    const started = now(), usage = { inputTokens: 0, outputTokens: 0, costNanodollars: 0, attempts: 0, ambiguousAttempts: 0 };
    let pause = null, batches = 0, evaluated = 0, insufficient = 0;
    while (!batches && !signal?.aborted && now() - started < workMs && taskLive(task)) {
      const work = ownWork(), search = acceptedSearch(ownerId, searchId), viewer = admitted();
      if (!viewer || !work || search?.revision !== work.revision || !watched(work)) break;
      if (feed.coverage().stale) { pause = 'import_unavailable'; break; }
      if (search.conditionKey !== work.condition_key || !executionAvailable()) {
        const reason = readOnlyProvider ? null : provider?.readiness?.().reason;
        pause = ['budget_exhausted', 'budget_halted'].includes(reason) ? reason : 'dependency_unavailable'; break;
      }
      const candidates = new Map(nextChecks(search, work, viewer, batchSize).map((row) => [row.id, row]));
      if (!candidates.size) break;
      const verdict = (id, decision) => ({ id, decision, evidenceKey: candidates.get(id).evidence_key });
      const plan = planJevBatch(search.condition, [...candidates.values()].map((row) => row.job), { maxCandidates: batchSize });
      // Evidence too large for a request is decided without one.
      if (plan.skipped.length) insufficient += saveVerdicts(search, plan.skipped.map((id) => verdict(id, 'insufficient_evidence')));
      if (!plan.selected.length) { if (plan.skipped.length) continue; pause = 'invalid_evidence'; break; }
      const subject = viewer.visitor ? { scope: 'visitor', id: ownerId } : { scope: 'account', id: ownerId };
      let result;
      try {
        result = await classify({ subject, condition: search.condition, jobs: plan.selected.map((j) => j.job) }, workMs - (now() - started), signal);
      } catch (e) {
        usage.attempts += e.attempts ?? 0; usage.ambiguousAttempts += e.ambiguousAttempts ?? 0;
        pause = ['budget_exhausted', 'budget_halted', 'budget_unavailable', 'usage_overrun', 'dependency_unavailable'].includes(e.code) ? e.code : 'provider_unavailable'; break;
      }
      batches++; evaluated += result.decisions.length;
      for (const key of ['inputTokens', 'outputTokens']) usage[key] += result.usage?.[key] ?? 0;
      for (const key of ['costNanodollars', 'attempts', 'ambiguousAttempts']) usage[key] += result[key] ?? 0;
      if (admitted()) saveVerdicts(search, result.decisions.map((d) => verdict(d.id, d.decision)));
    }
    const output = { schemaVersion: 2, classifierVersion: currentVersion(), batches, evaluated, insufficient,
      ...usage, latencyMs: Math.max(0, now() - started), pause };
    return tx(() => {
      if (!admitted()) return failed('processing_unavailable');
      if (signal?.aborted || !taskLive(task)) return failed('task_interrupted');
      const status = pause ? 'warning' : 'succeeded', at = now();
      if (ownWork()) db.prepare('UPDATE justup_match_work SET pause_code=?,retry_at=?,updated_at=? WHERE owner_id=? AND search_id=? AND cohort=?')
        .run(pause, pause ? at + (pause === 'budget_exhausted' ? 60_000 : 5000) : null, at, ownerId, searchId, cohort);
      if (!tasks.complete(task.id, task.leaseToken, { status, output })) throw err('revision_conflict', 409);
      return { status, output, committed: true };
    });
  }

  // Delete the links a condition selects, and the verdicts no other search links.
  function deleteLinks(where, ...values) {
    const keys = new Set(db.prepare(`DELETE FROM justup_match_links WHERE ${where} RETURNING condition_key`).all(...values).map((row) => row.condition_key));
    for (const key of keys) db.prepare('DELETE FROM justup_match_verdicts WHERE condition_key=? AND NOT EXISTS (SELECT 1 FROM justup_match_links WHERE condition_key=?)').run(key, key);
  }
  function deleteWork(where, ...values) {
    for (const work of db.prepare(`DELETE FROM justup_match_work WHERE ${where} RETURNING owner_id,task_id`).all(...values)) if (work.task_id) tasks.delete(work.owner_id, work.task_id);
  }
  function cleanup() {
    const before = now() - RETENTION_MS;
    deleteWork('updated_at<=?', before);
    deleteLinks('used_at<=?', before);
    db.prepare('DELETE FROM justup_match_verdicts WHERE expires_at<=?').run(now());
    ledger?.cleanup();
  }
  /** Start again from the newest posting after an option or follow change. Verdicts stay. */
  function resetSearch(ownerId, searchId) {
    for (const work of db.prepare('DELETE FROM justup_match_work WHERE owner_id=? AND search_id=? RETURNING owner_id,task_id').all(ownerId, searchId)) dropPendingTask(work);
  }
  function deleteSearchData(ownerId, searchId) {
    deleteWork('owner_id=? AND search_id=?', ownerId, searchId);
    deleteLinks('owner_id=? AND search_id=?', ownerId, searchId);
  }
  function deleteAccountData(ownerId) {
    deleteWork('owner_id=?', ownerId);
    deleteLinks('owner_id=?', ownerId);
    ledger?.deleteOwner(ownerId);
  }
  // Verdicts are reusable evidence, never an access grant. A visitor's links and
  // work move to the account without their tasks; every later read still checks
  // current access.
  function transferOwner(from, to) {
    for (const work of db.prepare('SELECT * FROM justup_match_work WHERE owner_id=?').all(from)) if (work.task_id) tasks.delete(from, work.task_id);
    db.prepare('UPDATE OR IGNORE justup_match_work SET owner_id=?,task_id=NULL WHERE owner_id=?').run(to, from);
    db.prepare('INSERT OR IGNORE INTO justup_match_links SELECT ?,search_id,condition_key,used_at FROM justup_match_links WHERE owner_id=?').run(to, from);
    deleteAccountData(from);
  }
  return { available, page, hiddenCount, runTask, transferOwner, resetSearch, deleteSearchData, deleteAccountData, cleanup,
    capabilities: () => ({ aiMatching: available() }), readiness: () => {
      const ready = available();
      return { ...provider?.readiness?.(), available: ready, reason: ready ? null : 'dependency_unavailable',
        role: readOnlyProvider ? 'queue' : 'worker', executionAvailable: executionAvailable() };
    },
    taskResult: () => undefined };
}
