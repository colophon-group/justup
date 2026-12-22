// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

// The parts the API judges itself and sends as `{ok}`. A failing one makes the site unhealthy for every reader of the answer;
// health.test.mjs compares this list with what the API sends.
export const CHECKS = {
  deletionJournal: { name: 'deletion journal', failure: 'cannot be written, so nobody can delete an account or a search' },
  maintenance: { name: 'maintenance', failure: 'fails, so expired data stays stored; the lines maintenance_failed in the log of the API name the part' },
  spend: { name: 'model providers', failure: 'are not all in use: one is off until an operator clears it, and the log of the runner or the API names it with the reason' },
};

// An API that is up but not ready answers 503 with the same body. JSON without the API's fields, as the site's Worker
// gives while the API is away, has the error code `not_from_api`.
export async function readHealth(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const answer = await response.json() ?? {}, { ready, coverage, ingest } = answer, checks = Object.keys(CHECKS);
  // Without an accepted sweep there are no times; beside one, a missing or broken time must not pass as healthy.
  const time = value => ingest?.lastSuccess ? Date.parse(value ?? '') : null, changedAt = time(coverage?.verifiedAt), acceptedAt = time(ingest?.lastSuccess?.finishedAt);
  if ([ready, coverage?.stale, ...checks.map(key => answer[key]?.ok)].some(value => typeof value !== 'boolean') || !ingest || Number.isNaN(changedAt) || Number.isNaN(acceptedAt)) throw Object.assign(new Error('The health answer is not from the Justup API'), { code: 'not_from_api' });
  return { ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun,
    // When the listings last changed at the source, and when the last sweep was accepted.
    changedAt, acceptedAt, failing: checks.filter(key => !answer[key].ok) };
}

// The build ID that the site reports, or null when the answer has none.
export async function readBuild(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/version`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  const build = response.ok ? (await response.json())?.buildIdentity : null;
  return /^[a-f0-9]{64}$/u.test(build) ? build : null;
}

// Whether people can request sign-in codes now, and when they can again if the API knows.
export async function readSignInCodes(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/session`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  const authentication = response.ok ? (await response.json()).authentication : undefined;
  if (typeof authentication?.codesEnabled !== 'boolean') throw new Error('The session answer does not say whether codes can be sent');
  const resumesAt = Date.parse(authentication.codesResumeAt ?? '');
  return { enabled: authentication.codesEnabled, resumesAt: Number.isNaN(resumesAt) ? null : resumesAt };
}

export function describeHealth({ ready, paused, outdated, lastRun, changedAt, acceptedAt, failing }, now = Date.now()) {
  const minutes = at => at === null ? null : Math.floor((now - at) / 60_000), problems = [];
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (acceptedAt === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push('Listings are no longer current: no sweep was accepted in time, or the source stands still.');
  for (const key of failing) problems.push(`The ${CHECKS[key].name} ${CHECKS[key].failure}.`);
  return { healthy: !problems.length, lastSweepAgeMinutes: minutes(acceptedAt), listingsAgeMinutes: minutes(changedAt), problems };
}
