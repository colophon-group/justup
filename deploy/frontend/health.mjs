// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

// An API that is up but not ready answers 503 with the same body.
export async function readHealth(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest } = await response.json();
  // Without an accepted sweep there is no time; beside one, a missing or broken time must not pass as healthy.
  const acceptedAt = ingest?.lastSuccess ? Date.parse(ingest.lastSuccess.finishedAt ?? '') : null;
  // The source's last change that sweep read. An empty sweep has none.
  const changedAt = coverage?.verifiedAt == null ? null : Date.parse(coverage.verifiedAt);
  if (typeof ready !== 'boolean' || typeof coverage?.stale !== 'boolean' || !ingest || Number.isNaN(acceptedAt) || Number.isNaN(changedAt)) throw new Error('The health answer is not from the Justup API');
  return { ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun, acceptedAt, changedAt };
}

export function describeHealth({ ready, paused, outdated, lastRun, acceptedAt, changedAt }, now = Date.now()) {
  const minutes = time => time === null ? null : Math.floor((now - time) / 60_000), problems = [];
  const lastSweepAgeMinutes = minutes(acceptedAt), listingsAgeMinutes = minutes(changedAt);
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (acceptedAt === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push(`Listings are no longer current: the last change read from the source is ${listingsAgeMinutes} minutes old.`);
  return { healthy: !problems.length, lastSweepAgeMinutes, listingsAgeMinutes, problems };
}
