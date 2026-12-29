// The AI filter: stored verdicts joined to the ordinary search query decide what
// a page shows, and one small work row per search schedules the next checks.
// Read when changing how postings are checked, delivered or kept.
import { randomUUID } from 'node:crypto';
import { canonicalCondition, CLASSIFIER_VERSION, JEV_MAX_CANDIDATES, planJevBatch } from './jev.mjs';
import { conditions } from './job-search.mjs';
import { conditionHash, createVerdicts, DECISIONS, precedes, RETENTION_MS } from './match-verdicts.mjs';
import { spendSubject, utcDay } from './spend-ledger.mjs';
import { DAY_MS, SOURCE_WINDOW_MS, transaction } from './store.mjs';
import { readerAdmission } from './tasks.mjs';

// Why spend paused checks, by the ledger scope that refused: the part of the day or of
// the rolling month for readers without paid access, the visitors' part of the day or
// the month before Plus is on sale, the reader's own part of the day, or the whole month.
// Every other scope is a daily limit. The browser words each of them.
const SPEND_PAUSES = {
  share: 'free_checks_used',
  visitors: 'visitor_checks_used',
  share_month: 'free_checks_used_month',
  visitors_month: 'visitor_checks_used_month',
  visitor: 'own_checks_used',
  account: 'own_checks_used',
  month: 'budget_exhausted_month',
};
const spendPause = (scope) => SPEND_PAUSES[scope] ?? 'budget_exhausted';
const isSpendPause = (code) => code === 'budget_exhausted' || Object.values(SPEND_PAUSES).includes(code);
// The wait after a failed batch. While the provider is unreachable or overloaded it doubles with
// each failure in a row, and no search asks before it ends; an answer that cannot be used says nothing about the next.
const OUTAGE_PAUSE_MS = 10_000, MAX_OUTAGE_PAUSE_MS = 120_000;

/**
 * Checks run only while someone reads the search: a page or count read within
 * this long. A live snapshot counts as a read once after each sweep.
 */
export const READ_WINDOW_MS = 10_000;
// A read this soon after the last recorded one is not recorded again.
const READ_MARK_MS = 5000;
const SQLITE_BUSY = 5;
/** How long a posting whose description could not be read stays unchecked. */
export const UNREAD_RETRY_MS = 3_600_000;
// A check reads this many descriptions at once, for at most this long.
const DESCRIPTION_READS = 6, DESCRIPTION_READ_MS = 15_000;
// A paused search is tried again after this long at the earliest.
const PAUSE_MS = 5000;
// After a used-up limit, and after a full task queue, only this long after.
const LIMIT_PAUSE_MS = 60_000;
// One full attempt of the provider client. A call that could not finish would be paid for nothing.
const CLASSIFY_MS = 15_000;
// The runner's reasons for stopping a task that has only lost its lease.
const LEASE_LOST = ['revision_conflict', 'task_interrupted'];
const err = (code, status = 400) => Object.assign(new Error('Matching request could not finish.'), { code, status });
const failed = (errorCode) => ({ status: 'failed', errorCode, output: null });
const validVersion = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const terminal = (t) => !t || ['succeeded', 'warning', 'failed', 'cancelled'].includes(t.status);

// provider: the JEV client ({available, classify, classifierVersion, readiness}); the worker role
// needs it, the API role never has one. descriptions: reads a posting's description
// (server/descriptions.mjs), needed with a provider. runnerClassifier (API role): returns the
// classifier version the same-build runner publishes in its heartbeat while it
// can execute AI matching, otherwise null. ledger: the shared spend ledger, whose
// owner rows go with the owner's other matching data. batchSize: postings per request, fewer than JEV_MAX_CANDIDATES only in tests.
export function createMatchingService({ db, feed, tasks, config = {}, now = Date.now, provider = null, descriptions = null, ledger = null,
  batchSize = JEV_MAX_CANDIDATES, runnerClassifier, readOnlyProvider = false, ownerAuthority, taskAdmission, readingPreferences } = {}) {
  if (!db || !feed?.coverage || !feed?.publicJob || !tasks?.enqueue || !tasks?.get || !tasks?.complete) throw new TypeError('Matching dependencies are required.');
  if (typeof readOnlyProvider !== 'boolean' || (runnerClassifier != null && typeof runnerClassifier !== 'function')) throw new TypeError('Invalid matching role configuration.');
  // Verdicts are keyed by the classifier version. A worker uses its provider's
  // version and executes only work of it, so fake verdicts never reach a live
  // search. The API takes the version its runner publishes and keeps the last
  // one seen while the runner is away, so a missed heartbeat hides no verdict.
  if (provider && (!validVersion(provider.classifierVersion) || !readOnlyProvider && typeof descriptions?.read !== 'function')) throw new TypeError('Invalid matching role configuration.');
  let lastRunnerVersion = CLASSIFIER_VERSION, outagesInARow = 0, outageUntil = 0;
  const pauseMs = (pause, outage) => isSpendPause(pause) ? LIMIT_PAUSE_MS
    : pause !== 'provider_unavailable' ? PAUSE_MS
    : outage ? Math.min(MAX_OUTAGE_PAUSE_MS, OUTAGE_PAUSE_MS * 2 ** (outagesInARow - 1)) : OUTAGE_PAUSE_MS;
  // What is left of the pause after an outage. A clock that steps back never makes it longer than the longest pause.
  function outageLeft() {
    outageUntil = Math.min(outageUntil, now() + MAX_OUTAGE_PAUSE_MS);
    return Math.max(0, outageUntil - now());
  }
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
  // AI filter batches run in the runner's reader place, so their 30 s bound is also how long one can keep a paid search waiting.
  const workMs = config.matching?.workMs ?? 30_000;
  // Accepted rows kept checked ahead of what the reader has fetched: one page by default.
  const lookahead = config.matching?.lookahead ?? 12;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > JEV_MAX_CANDIDATES
      || !Number.isInteger(lookahead) || lookahead < 12 || lookahead > 48
      || !Number.isInteger(workMs) || workMs < 1 || workMs > 60_000) throw new TypeError('Invalid matching bounds.');
  db.exec(`
    -- Scheduling only. Losing a row costs nothing but a restart from the newest posting.
    CREATE TABLE IF NOT EXISTS justup_match_work (
      owner_id TEXT NOT NULL, search_id TEXT NOT NULL, cohort TEXT NOT NULL CHECK (cohort IN ('visible','hidden')),
      revision INTEGER NOT NULL, condition_id INTEGER NOT NULL,
      generation TEXT NOT NULL, -- the sweep last read
      delivered_at INTEGER, delivered_id TEXT, -- the lowest row the reader has fetched
      read_at INTEGER NOT NULL, task_id TEXT, pause_code TEXT, retry_at INTEGER, updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, search_id, cohort)
    ) STRICT, WITHOUT ROWID;`);
  const verdicts = createVerdicts({ db, now, generation: () => feed.generation() });
  const tx = (work) => db.isTransaction ? work() : transaction(db, work);
  // Reads that must agree: a sweep in another process can end between two of them.
  const reading = (work) => db.isTransaction ? work() : transaction(db, work, 'DEFERRED');
  // A write that a page can do without: null when another process holds the
  // write lock. Waiting would stop every reader while a sweep commits.
  function writeUnlessBusy(work) {
    if (db.isTransaction) return work();
    const { timeout } = db.prepare('PRAGMA busy_timeout').get();
    db.exec('PRAGMA busy_timeout=0');
    try { return transaction(db, work); } catch (error) {
      if ((error.errcode & 0xff) !== SQLITE_BUSY) throw error;
      return null;
    } finally { db.exec(`PRAGMA busy_timeout=${timeout}`); }
  }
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
    return { ownerId, searchId, revision: row.revision, condition, conditionHash: conditionHash(condition, currentVersion()), match: conditions(db, filters) };
  }
  // The postings this reader sees, or those of the newest two days, which are
  // only counted for a reader without full access.
  function rangeOf(viewer, cohort) {
    const at = now(), limited = viewer.access?.fullAccess !== true;
    if (cohort === 'hidden') return { name: 'hidden', lower: at - 2 * DAY_MS + 1, upper: at };
    return { name: limited ? 'visible:limited' : 'visible:full', lower: at - SOURCE_WINDOW_MS, upper: at - (limited ? 2 * DAY_MS : 0) };
  }
  function posting({ id }) {
    const { company_id, data_json } = db.prepare('SELECT company_id,data_json FROM justup_jobs WHERE id=?').get(id);
    return { ...JSON.parse(data_json), companyId: feed.canonicalCompanyId?.(company_id) ?? company_id };
  }
  // The one rule for what a reader is shown: every accepted posting below
  // `after`, whatever is undecided above or between them, and never an undecided
  // one. Returns one row more than `limit` when there are more, the newest
  // undecided posting, and whether that one lies above the end of the page.
  function shownRows(search, range, { after = null, limit }) {
    const undecided = verdicts.firstUndecided(search, range), rows = verdicts.accepted(search, range, { after, limit: limit + 1 });
    const end = rows[Math.min(limit, rows.length) - 1] ?? after;
    return { rows, undecided, newerUnchecked: undecided !== null && end !== null && precedes(undecided, end) };
  }

  const workRow = (ownerId, searchId, cohort) => db.prepare('SELECT * FROM justup_match_work WHERE owner_id=? AND search_id=? AND cohort=?').get(ownerId, searchId, cohort) ?? null;
  const watched = (work) => now() - work.read_at < READ_WINDOW_MS;
  // A running check is paid for: it goes on, and its verdicts stay useful to the condition.
  function dropPendingTask(work) {
    if (work.task_id && tasks.get(work.owner_id, work.task_id)?.status === 'pending') tasks.delete(work.owner_id, work.task_id);
  }
  // Whether this read moves the reader on to a lower row.
  const further = (work, last) => last !== null && (work?.delivered_at == null || precedes({ first: work.delivered_at, id: work.delivered_id }, last));
  // Record a read and the lowest row it fetched. A live snapshot is a read only
  // when a sweep has ended since the last one, and fetches nothing.
  function touch(search, cohort, work, { generation, last }) {
    const at = now(), key = [search.ownerId, search.searchId, cohort], id = verdicts.link(search);
    if (work && (work.revision !== search.revision || work.condition_id !== id)) {
      dropPendingTask(work);
      db.prepare('DELETE FROM justup_match_work WHERE owner_id=? AND search_id=? AND cohort=?').run(...key);
      work = null;
    }
    if (!work) db.prepare('INSERT INTO justup_match_work(owner_id,search_id,cohort,revision,condition_id,generation,read_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(...key, search.revision, id, generation, at, at);
    const moved = further(work, last), clearPause = staleDailyPause(work);
    db.prepare(`UPDATE justup_match_work SET generation=?,read_at=?,updated_at=?${moved ? ',delivered_at=?,delivered_id=?' : ''}${clearPause ? ',pause_code=NULL,retry_at=NULL' : ''} WHERE owner_id=? AND search_id=? AND cohort=?`)
      .run(generation, at, at, ...(moved ? [last.first, last.id] : []), ...key);
    return workRow(...key);
  }
  // The newest undecided postings to check now. The visible part stops once
  // `lookahead` accepted rows lie below the last one fetched; the hidden count
  // needs every posting, after the visible part has none left.
  function nextChecks(search, work, viewer, limit) {
    const range = rangeOf(viewer, work.cohort);
    if (work.cohort === 'hidden') {
      if (viewer.access?.fullAccess === true || verdicts.firstUndecided(search, rangeOf(viewer, 'visible'))) return [];
      return verdicts.undecided(search, range, { limit });
    }
    const after = work.delivered_at == null ? null : { first: work.delivered_at, id: work.delivered_id };
    const ahead = verdicts.accepted(search, range, { after, limit: lookahead });
    return verdicts.undecided(search, range, { before: ahead[lookahead - 1], limit });
  }
  // A daily spend pause ends at 00:00 UTC; a monthly one stays past midnight until checks resume.
  const staleDailyPause = (work) => work != null && isSpendPause(work.pause_code) && !work.pause_code.endsWith('_month')
    && utcDay(work.retry_at != null ? work.retry_at - LIMIT_PAUSE_MS : work.updated_at) < utcDay(now());
  // What is left of a work row's stored pause. A time further away than the longest pause was
  // written before the clock stepped back; readWork cuts it in the row so that it passes.
  function pauseLeft(work) {
    if (work?.retry_at == null || staleDailyPause(work)) return 0;
    return Math.max(0, Math.min(work.retry_at, now() + MAX_OUTAGE_PAUSE_MS) - now());
  }
  const wantsCheck = (search, work, viewer) => watched(work) && pauseLeft(work) === 0 && available()
    && terminal(work.task_id ? tasks.get(work.owner_id, work.task_id) : null) && nextChecks(search, work, viewer, 1).length > 0;
  // Whether a check is queued, running or due, so that more is decided without another visit.
  const checking = (search, work, viewer) => !work || !terminal(work.task_id ? tasks.get(work.owner_id, work.task_id) : null) || wantsCheck(search, work, viewer);
  // Whether the last check's pause still applies while the runner is away: a monthly limit stays
  // past midnight, while a daily one ends at 00:00 UTC, as the limits count days.
  const pausedToday = (work) => work?.pause_code != null && (work.pause_code.endsWith('_month')
    || (work.retry_at != null && utcDay(work.retry_at - LIMIT_PAUSE_MS) === utcDay(now())));
  function schedule(work, viewer, admission) {
    const set = (taskId, pauseCode, retryAt) => db.prepare('UPDATE justup_match_work SET task_id=?,pause_code=?,retry_at=?,updated_at=? WHERE owner_id=? AND search_id=? AND cohort=?')
      .run(taskId, pauseCode, retryAt, now(), work.owner_id, work.search_id, work.cohort);
    try {
      taskAdmission?.(work.owner_id, viewer.interfaceLocale);
      const task = tasks.enqueue({ ownerId: work.owner_id, kind: 'ai_match', requestKey: `match:${randomUUID()}`, admission, payload: { searchId: work.search_id, cohort: work.cohort,
        ...(viewer.processingPolicy ? { presentationLocale: viewer.processingPolicy.locale, policyKey: viewer.processingPolicy.key } : {}) } });
      // What stopped the last check stays the reason until one succeeds, unless a daily spend pause ended at 00:00 UTC.
      set(task.id, work.task_id && work.pause_code !== 'import_unavailable' && !staleDailyPause(work) ? work.pause_code : null, null);
    } catch (error) {
      if (error.code !== 'task_limit' && error.code !== 'queue_busy') throw error;
      set(null, 'task_limit', now() + LIMIT_PAUSE_MS);
    }
  }
  // Record the read and queue the next check, when there is anything to write.
  // Returns the work row, or null while a new search could not be recorded.
  function readWork(search, cohort, viewer, { snapshot, last = null, networkKey = null }) {
    const generation = feed.generation() ?? 'unavailable', known = workRow(search.ownerId, search.searchId, cohort);
    const current = known?.revision === search.revision && known.condition_id === verdicts.conditionId(search);
    const arrived = !current || known.generation !== generation;
    const mark = arrived || !snapshot && (now() - known.read_at >= READ_MARK_MS || further(known, last));
    const clamp = known?.retry_at != null && known.retry_at > now() + MAX_OUTAGE_PAUSE_MS;
    if (!mark && !clamp && !reading(() => wantsCheck(search, known, viewer))) return known;
    writeUnlessBusy(() => {
      const work = mark ? touch(search, cohort, known, { generation, last: snapshot ? null : last }) : known;
      if (work?.retry_at != null && work.retry_at > now() + MAX_OUTAGE_PAUSE_MS) {
        const latest = now() + MAX_OUTAGE_PAUSE_MS;
        db.prepare('UPDATE justup_match_work SET retry_at=? WHERE owner_id=? AND search_id=? AND cohort=?').run(latest, work.owner_id, work.search_id, work.cohort);
        work.retry_at = latest;
      }
      if (wantsCheck(search, work, viewer)) schedule(work, viewer, readerAdmission({ networkKey, viewer }));
    });
    return workRow(search.ownerId, search.searchId, cohort);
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
   * Accepted postings in feed order after `position` ({first, id}). The state is
   * `exhausted` only when nothing is undecided, above the position or below it.
   * An empty page returns the position it was given.
   */
  function page({ position = null, limit = 12, snapshot = false, networkKey = null, ...request }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > (snapshot ? 96 : 50)) throw err('invalid_limit');
    const { viewer, search } = admit(request), coverage = feed.coverage(), range = rangeOf(viewer, 'visible');
    const envelope = { searchId: search.searchId, revision: search.revision, asOf: new Date(now()).toISOString(), coverage };
    if (coverage.stale) return { ...envelope, items: [], continuation: { position, state: 'paused', retryAfterMs: 5000 }, ai: { status: 'import_unavailable' } };
    const { rows, undecided, newerUnchecked, items, lacking } = reading(() => {
      const shown = shownRows(search, range, { after: position, limit });
      return { ...shown, items: shown.rows.slice(0, limit).map((row) => feed.publicJob(posting(row))),
        lacking: !shown.undecided && verdicts.anyLacking(search, range) };
    });
    const last = rows[Math.min(limit, rows.length) - 1] ?? null, work = readWork(search, 'visible', viewer, { snapshot, last, networkKey });
    // How the checks stand, whatever this page holds.
    const left = pauseLeft(work), statusCode = staleDailyPause(work) ? null : work?.pause_code;
    const checks = !undecided ? { state: 'exhausted', status: lacking ? 'insufficient_evidence' : 'complete', retryAfterMs: null }
      : left > 0 ? { state: 'paused', status: work.pause_code, retryAfterMs: left }
      : !available() ? { state: 'paused', status: pausedToday(work) ? work.pause_code : 'dependency_unavailable', retryAfterMs: 5000 }
      : { state: 'pending', status: statusCode ?? (reading(() => checking(search, work, viewer)) ? 'matching' : 'waiting'), retryAfterMs: 3000 };
    const { state, retryAfterMs } = rows.length > limit ? { state: 'open', retryAfterMs: null } : checks;
    return { ...envelope, items, ai: { status: checks.status, newerUnchecked },
      continuation: { position: state === 'exhausted' ? null : last ? { first: last.first, id: last.id } : position, state, retryAfterMs } };
  }
  /** How many accepted postings of the newest two days a reader without full access is not shown. */
  function hiddenCount({ snapshot = false, networkKey = null, ...request }) {
    const { viewer, search } = admit(request), range = rangeOf(viewer, 'hidden');
    if (feed.coverage().stale) return { status: 'unavailable', count: null };
    if (viewer.access?.fullAccess === true) return { status: 'exact', count: 0 };
    readWork(search, 'hidden', viewer, { snapshot, networkKey });
    return reading(() => {
      const undecided = verdicts.firstUndecided(search, range), count = verdicts.countAccepted(search, range);
      if (!undecided && !verdicts.anyLacking(search, range)) return { status: 'exact', count };
      if (undecided && !count && !verdicts.anyDecided(search, range)) return { status: available() ? 'pending' : 'unavailable', count: null };
      return { status: 'lower_bound', count };
    });
  }

  /** What a live snapshot of this search depends on here. It changes with every kept verdict of the condition, every pause and its end. */
  function progress(ownerId, searchId) {
    const search = acceptedSearch(ownerId, searchId);
    const work = workRow(ownerId, searchId, 'visible');
    return { available: available(), verdicts: search && verdicts.changes(search), watched: work !== null && watched(work), checking: work?.task_id != null && !terminal(tasks.get(ownerId, work.task_id)),
      work: db.prepare('SELECT cohort,revision,condition_id,pause_code,retry_at FROM justup_match_work WHERE owner_id=? AND search_id=? ORDER BY cohort').all(ownerId, searchId) };
  }
  /** Which of these postings are accepted under the condition for their current text. It starts no check. */
  const acceptedIds = (condition, ids) => verdicts.acceptedOf({ conditionHash: conditionHash(canonicalCondition(condition), currentVersion()) }, ids);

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
      const read = await Promise.all(group.map((row) => descriptions.read(row.job, { until, signal })));
      read.forEach(({ text, error, retryAt: hostReadyAt }, index) => {
        if (error === 'deferred') retryAt = Math.max(retryAt ?? 0, hostReadyAt);
        else if (error) unchecked.push({ ...group[index], keepMs: ['unavailable', 'missing'].includes(error) ? UNREAD_RETRY_MS : RETENTION_MS });
        else ready.push({ ...group[index].job, bodyText: text });
      });
      // Nothing came back: the host is likely down, so do not mark the whole list unchecked at once.
      if (read.every(({ error }) => error === 'unavailable')) retryAt = now() + PAUSE_MS;
      plan = planJevBatch(condition, ready, { maxCandidates: batchSize });
      if (plan.selected.length + plan.skipped.length < ready.length) break;
    }
    for (const id of plan?.skipped ?? []) unchecked.push(candidates.find((row) => row.id === id));
    return { plan, unchecked, retryAt };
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
  const save = (search, judged) => tx(() => { const kept = verdicts.save(search, judged); verdicts.prune(); return kept; });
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
    let pause = null, outage = false, resumeAt = 0, batches = 0, evaluated = 0, insufficient = 0;
    while (!batches && !signal?.aborted && now() - started < workMs && taskLive(task)) {
      const work = ownWork(), search = acceptedSearch(ownerId, searchId), viewer = admitted();
      if (!viewer || !work || search?.revision !== work.revision || !watched(work)) break;
      if (feed.coverage().stale) { pause = 'import_unavailable'; break; }
      if (verdicts.conditionId(search) !== work.condition_id || !executionAvailable()) {
        const ready = readOnlyProvider ? null : provider?.readiness?.();
        pause = ready?.reason === 'budget_exhausted' ? spendPause(ready.scope)
          : ready?.reason === 'budget_halted' ? 'budget_halted' : 'dependency_unavailable';
        break;
      }
      const candidates = reading(() => nextChecks(search, work, viewer, batchSize).map((row) => ({ ...row, job: posting(row) })));
      if (!candidates.length) break;
      const { plan, unchecked, retryAt } = await describe(candidates, search.condition, signal, () => !signal?.aborted && taskLive(task));
      if (unchecked.length && admitted()) insufficient += save(search, unchecked.map((row) => ({ ...row, decision: 'insufficient_evidence' })));
      if (signal?.aborted || !taskLive(task) || !admitted()) break;
      if (!plan?.selected.length) {
        if (retryAt == null) continue;
        pause = 'dependency_unavailable'; resumeAt = retryAt; break;
      }
      // The texts are kept in memory, so the next task can use them at once.
      if (workMs - (now() - started) < Math.min(CLASSIFY_MS, workMs / 2)) break;
      if (outageLeft()) { pause = 'provider_unavailable'; break; }
      const subject = spendSubject(ownerId, viewer, () => taskLive(task));
      let result;
      try {
        result = await classify({ subject, condition: search.condition, jobs: plan.selected.map((j) => j.job) }, workMs - (now() - started), signal);
      } catch (e) {
        usage.attempts += e.attempts ?? 0; usage.ambiguousAttempts += e.ambiguousAttempts ?? 0;
        pause = e.code === 'budget_exhausted' ? spendPause(e.scope)
          : ['budget_halted', 'budget_unavailable', 'usage_overrun', 'dependency_unavailable'].includes(e.code) ? e.code : 'provider_unavailable';
        outage = ['provider_unavailable', 'provider_timeout'].includes(e.code);
        if (outage) { outagesInARow++; outageUntil = now() + pauseMs(pause, outage); }
        break;
      }
      outagesInARow = 0; outageUntil = 0;
      batches++; evaluated += result.decisions.length;
      for (const key of ['inputTokens', 'outputTokens']) usage[key] += result.usage?.[key] ?? 0;
      for (const key of ['costNanodollars', 'attempts', 'ambiguousAttempts']) usage[key] += result[key] ?? 0;
      if (admitted()) save(search, result.decisions.map(({ id, decision }) => ({ ...candidates.find((row) => row.id === id), decision })));
      // The rest of the list waits as long as the host does.
      if (retryAt != null && retryAt - now() > PAUSE_MS) { pause = 'dependency_unavailable'; resumeAt = retryAt; }
    }
    const output = { schemaVersion: 2, classifierVersion: currentVersion(), batches, evaluated, insufficient,
      ...usage, latencyMs: Math.max(0, now() - started), pause };
    return tx(() => {
      if (!admitted()) return failed('processing_unavailable');
      if (signal?.aborted || !taskLive(task)) return failed('task_interrupted');
      const status = pause ? 'warning' : 'succeeded', at = now();
      const work = ownWork();
      const waitMs = pause ? (pause === 'provider_unavailable' && outageLeft() || pauseMs(pause, outage)) : 0;
      if (work) db.prepare('UPDATE justup_match_work SET pause_code=?,retry_at=?,updated_at=? WHERE owner_id=? AND search_id=? AND cohort=?')
        .run(pause ?? (batches || insufficient ? null : work.pause_code), pause ? Math.max(resumeAt, at + waitMs) : null, at, ownerId, searchId, cohort);
      if (!tasks.complete(task.id, task.leaseToken, { status, output })) throw err('revision_conflict', 409);
      return { status, output, committed: true };
    });
  }

  function deleteWork(where, ...values) {
    for (const work of db.prepare(`DELETE FROM justup_match_work WHERE ${where} RETURNING owner_id,task_id`).all(...values)) if (work.task_id) tasks.delete(work.owner_id, work.task_id);
  }
  const cleanup = () => tx(() => {
    const before = now() - RETENTION_MS;
    deleteWork('updated_at<=?', before);
    verdicts.unlink('used_at<=?', before);
    verdicts.prune();
    ledger?.cleanup();
  });
  /** Start again from the newest posting after an option or follow change. Verdicts stay. */
  function resetSearch(ownerId, searchId) {
    for (const work of db.prepare('DELETE FROM justup_match_work WHERE owner_id=? AND search_id=? RETURNING owner_id,task_id').all(ownerId, searchId)) dropPendingTask(work);
  }
  function deleteSearchData(ownerId, searchId) {
    deleteWork('owner_id=? AND search_id=?', ownerId, searchId);
    verdicts.unlink('owner_id=? AND search_id=?', ownerId, searchId);
  }
  function deleteAccountData(ownerId) {
    deleteWork('owner_id=?', ownerId);
    verdicts.unlink('owner_id=?', ownerId);
    ledger?.deleteOwner(ownerId);
  }
  // Verdicts are reusable evidence, never an access grant. A visitor's links and
  // work move to the account without their tasks; every later read still checks
  // current access.
  function transferOwner(from, to) {
    for (const work of db.prepare('SELECT * FROM justup_match_work WHERE owner_id=?').all(from)) if (work.task_id) tasks.delete(from, work.task_id);
    db.prepare('UPDATE OR IGNORE justup_match_work SET owner_id=?,task_id=NULL WHERE owner_id=?').run(to, from);
    verdicts.copyLinks(from, to);
    deleteAccountData(from);
  }
  return { name: 'matching', available, page, hiddenCount, progress, acceptedIds, runTask, transferOwner, resetSearch, deleteSearchData, deleteAccountData, cleanup,
    capabilities: () => ({ aiMatching: available() }), readiness: () => {
      const ready = available();
      return { ...provider?.readiness?.(), available: ready, reason: ready ? null : 'dependency_unavailable',
        role: readOnlyProvider ? 'queue' : 'worker', executionAvailable: executionAvailable() };
    },
    taskResult: () => undefined };
}
