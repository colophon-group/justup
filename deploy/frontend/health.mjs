// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

const read = (url, request, headers) => request(url, { redirect: 'error', cache: 'no-store', ...(headers ? { headers } : {}), signal: AbortSignal.timeout(15_000) });

// The parts the API judges itself and sends as `{ok}`. A failing one makes the site unhealthy for every reader of the answer.
// `works` is set when nothing has stopped yet. health.test.mjs compares this list with what the API sends.
export const CHECKS = {
  deletionJournal: { name: 'deletion journal', failure: 'cannot be written, so nobody can delete an account or a search' },
  maintenance: { name: 'maintenance', failure: 'fails, so expired data or deleted accounts can stay stored; the lines maintenance_failed in the log of the API name the part' },
  spend: { name: 'model providers', failure: 'are not all in use: one is off until an operator clears it, and the log of the runner or the API names it with the reason' },
  storage: { name: 'database', failure: 'has used three quarters of its allowed size; when it is nearly full, the ingest adds no more postings and fails with storage_reserved', works: true },
  sweep: { name: 'last accepted sweep', failure: 'left out many postings as unusable', works: true },
};
// A newer API can send a part that this list does not name.
export const UNNAMED = 'unnamed part ';
// Whether the other program has been silent for an hour: yes, no, or null while that cannot be told. While the site was away
// nobody was seen, and an API that started forgot whom it saw, so the hour counts from the later of the two. Only a sighting is a no.
const SILENT_MS = 3_600_000;
export function isSilent(watchers, name, answeredSince, now) {
  const { since, [name]: seenAt } = watchers;
  if (seenAt !== null && now - seenAt <= SILENT_MS) return false;
  return now - Math.max(since, answeredSince) > SILENT_MS ? true : null;
}
export const describePart = part => CHECKS[part] ?? { name: `${UNNAMED}${part}`, failure: 'reports a problem that this version has no words for; the API is newer, so ask from the release that runs' };

// An API that is up but not ready answers 503 with the same body. JSON without the API's fields, as the site's Worker
// gives while the API is away, has the error code `not_from_api`. The outside check (`outside`) and the operator mail (`host`)
// name themselves as `watcher` while their mails go out; the answer says when each last did, null when not since the API
// started, `since`. The Worker answers only at its own address, and the API names the one it was configured for.
export async function readHealth(origin, request = fetch, watcher = null, { version: readVersion = true } = {}) {
  const response = await read(`${origin}/api/v1/health`, request, watcher ? { 'X-Justup-Check': watcher } : {});
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const answer = await response.json() ?? {}, { ready, coverage, ingest, personCheck } = answer;
  const watchers = Object.fromEntries(['since', 'outside', 'host'].map(name => { const at = answer.watchers?.[name]; return [name, at === null && name !== 'since' ? null : Date.parse(at ?? '')]; }));
  // Without an accepted sweep there is no time; beside one, a missing or broken time must not pass as healthy.
  const acceptedAt = ingest?.lastSuccess ? Date.parse(ingest.lastSuccess.finishedAt ?? '') : null;
  // The source's last change that sweep read. An empty sweep has none.
  const changedAt = coverage?.verifiedAt == null ? null : Date.parse(coverage.verifiedAt);
  if ([ready, coverage?.stale, ...Object.keys(CHECKS).map(part => answer[part]?.ok)].some(value => typeof value !== 'boolean') || !ingest || Object.values(watchers).some(Number.isNaN) || Number.isNaN(changedAt) || Number.isNaN(acceptedAt)) throw Object.assign(new Error('The health answer is not from the Justup API'), { code: 'not_from_api' });
  const setAsideUntil = Date.parse(answer.deletionJournal.setAsideUntil ?? '');
  let host;
  if (readVersion) {
    const version = await read(`${origin}/api/v1/version`, request);
    if (!version.ok) throw new Error(`The version request was answered with ${version.status}`);
    host = (await version.json()).origin;
  }
  return { site: origin, ...(readVersion ? { host } : {}), ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun, lastSuccess: ingest.lastSuccess,
    // When the listings last changed at the source, and when the last sweep was accepted.
    acceptedAt, changedAt, journalSetAsideUntil: Number.isNaN(setAsideUntil) ? null : setAsideUntil, journalUnreadable: Number(answer.deletionJournal.unreadableLines) || 0,
    watchers, failing: Object.keys(answer).filter(part => part !== 'personCheck' && answer[part]?.ok === false),
    personCheckFault: personCheck?.ok === false ? String(personCheck.reason) : null };
}

// The build ID that the site reports, or null when the answer has none.
export async function readBuild(origin, request = fetch) {
  const response = await read(`${origin}/api/v1/version`, request);
  const build = response.ok ? (await response.json())?.buildIdentity : null;
  return /^[a-f0-9]{64}$/u.test(build) ? build : null;
}

// Whether people can request sign-in codes now, when they can again if the API knows, and whether sign-in and search are closed
// because the notices are not approved.
export async function readSignInCodes(origin, request = fetch) {
  const response = await read(`${origin}/api/v1/session`, request);
  const authentication = response.ok ? (await response.json()).authentication : undefined;
  if (typeof authentication?.codesEnabled !== 'boolean') throw new Error('The session answer does not say whether codes can be sent');
  const resumesAt = Date.parse(authentication.codesResumeAt ?? '');
  return { enabled: authentication.codesEnabled, closed: authentication.reason === 'policy_unavailable', resumesAt: Number.isNaN(resumesAt) ? null : resumesAt };
}

export function describeHealth({ site, host, ready, paused, outdated, lastRun, lastSuccess, changedAt, acceptedAt, failing, personCheckFault }, now = Date.now()) {
  const minutes = time => time === null ? null : Math.floor((now - time) / 60_000), problems = [];
  const lastSweepAgeMinutes = minutes(acceptedAt), listingsAgeMinutes = minutes(changedAt);
  if (typeof host !== 'string') problems.push('The host does not name its address, so it was not compared with the site.');
  else if (host !== site) problems.push(`The site is at ${site}, but the host has the address ${host} (JUSTUP_ORIGIN): every change a reader makes is refused.`);
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (acceptedAt === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push(`Listings are no longer current: the last change read from the source is ${listingsAgeMinutes} minutes old.`);
  for (const part of failing) {
    const { name, failure } = describePart(part);
    if (part === 'sweep' && Number.isSafeInteger(lastSuccess?.failed) && Number.isSafeInteger(lastSuccess?.found)) {
      problems.push(`The ${name} left out ${lastSuccess.failed} of ${lastSuccess.found} postings as unusable.`);
    } else problems.push(`The ${name} ${failure}.`);
  }
  if (personCheckFault) problems.push(`New browsers get no sign-in code, because the check that a person asks does not work: ${personCheckFault}`);
  return { healthy: !problems.length, lastSweepAgeMinutes, listingsAgeMinutes, problems };
}
