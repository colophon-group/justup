// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

// An API that is up but not ready answers 503 with the same body.
export async function readHealth(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest } = await response.json();
  // Without an accepted sweep there is no time; beside one, a missing or broken time must not pass as healthy.
  const verifiedAt = ingest?.lastSuccess ? Date.parse(coverage?.verifiedAt ?? '') : null;
  if (typeof ready !== 'boolean' || typeof coverage?.stale !== 'boolean' || !ingest || Number.isNaN(verifiedAt)) throw new Error('The health answer is not from the Justup API');
  return { ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun, verifiedAt };
}

// Whether people can request sign-in codes now, and when they can again if the API knows.
export async function readSignInCodes(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/session`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  const authentication = response.ok ? (await response.json()).authentication : undefined;
  if (typeof authentication?.codesEnabled !== 'boolean') throw new Error('The session answer does not say whether codes can be sent');
  const resumesAt = Date.parse(authentication.codesResumeAt ?? '');
  return { enabled: authentication.codesEnabled, resumesAt: Number.isNaN(resumesAt) ? null : resumesAt };
}

export function describeHealth({ ready, paused, outdated, lastRun, verifiedAt }, now = Date.now()) {
  const age = verifiedAt === null ? null : now - verifiedAt, problems = [];
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (age === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push('Listings are no longer current: no newer sweep was accepted in time.');
  return { healthy: !problems.length, lastSweepAgeMinutes: age === null ? null : Math.floor(age / 60_000), problems };
}
