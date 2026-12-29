// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

const read = (url, request) => request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });

// An API that is up but not ready answers 503 with the same body. The Worker answers only at its own address, and the API
// names the one it was configured for.
export async function readHealth(origin, request = fetch) {
  const response = await read(`${origin}/api/v1/health`, request);
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest, deletionJournal, maintenance, spend, storage, sweep } = await response.json() ?? {};
  // Without an accepted sweep there is no time; beside one, a missing or broken time must not pass as healthy.
  const acceptedAt = ingest?.lastSuccess ? Date.parse(ingest.lastSuccess.finishedAt ?? '') : null;
  // The source's last change that sweep read. An empty sweep has none.
  const changedAt = coverage?.verifiedAt == null ? null : Date.parse(coverage.verifiedAt);
  if ([ready, coverage?.stale, deletionJournal?.ok, maintenance?.ok, spend?.ok, storage?.ok, sweep?.ok].some(value => typeof value !== 'boolean') || !ingest || Number.isNaN(changedAt) || Number.isNaN(acceptedAt)) throw Object.assign(new Error('The health answer is not from the Justup API'), { code: 'not_from_api' });
  const setAsideUntil = Date.parse(deletionJournal.setAsideUntil ?? '');
  const version = await read(`${origin}/api/v1/version`, request);
  if (!version.ok) throw new Error(`The version request was answered with ${version.status}`);
  return { site: origin, host: (await version.json()).origin, ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun, lastSuccess: ingest.lastSuccess,
    // When the listings last changed at the source, and when the last sweep was accepted.
    acceptedAt, changedAt, journalOk: deletionJournal.ok, journalSetAsideUntil: Number.isNaN(setAsideUntil) ? null : setAsideUntil, journalUnreadable: Number(deletionJournal.unreadableLines) || 0,
    maintenanceOk: maintenance.ok, spendOk: spend.ok, storageOk: storage.ok, sweepOk: sweep.ok };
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

export function describeHealth({ site, host, ready, paused, outdated, lastRun, lastSuccess, changedAt, acceptedAt, journalOk, maintenanceOk, spendOk, storageOk, sweepOk }, now = Date.now()) {
  const minutes = time => time === null ? null : Math.floor((now - time) / 60_000), problems = [];
  const lastSweepAgeMinutes = minutes(acceptedAt), listingsAgeMinutes = minutes(changedAt);
  if (typeof host !== 'string') problems.push('The host does not name its address, so it was not compared with the site.');
  else if (host !== site) problems.push(`The site is at ${site}, but the host has the address ${host} (JUSTUP_ORIGIN): every change a reader makes is refused.`);
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (acceptedAt === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push(`Listings are no longer current: the last change read from the source is ${listingsAgeMinutes} minutes old.`);
  if (!sweepOk) problems.push(`The last accepted sweep left out ${lastSuccess.failed} of ${lastSuccess.found} postings as unusable.`);
  if (!journalOk) problems.push('The deletion journal cannot be written, so nobody can delete an account or a search.');
  if (!maintenanceOk) problems.push('Maintenance fails, so expired data or deleted accounts can stay stored. The log of the API names the part.');
  if (!spendOk) problems.push('A model provider is off until an operator clears it.');
  if (!storageOk) problems.push('The database has used three quarters of its allowed size. When it is nearly full, the ingest adds no more postings.');
  return { healthy: !problems.length, lastSweepAgeMinutes, listingsAgeMinutes, problems };
}
