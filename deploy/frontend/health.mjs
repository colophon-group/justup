// Reads the public health answer of the site and names what an operator has to act on. The API judges the age of the
// listings; no limit is repeated here.

const read = (url, request) => request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });

// An API that is up but not ready answers 503 with the same body. The Worker answers only at its own address, and the API
// names the one it was configured for.
export async function readHealth(origin, request = fetch) {
  const response = await read(`${origin}/api/v1/health`, request);
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest } = await response.json();
  // Without an accepted sweep there is no time; beside one, a missing or broken time must not pass as healthy.
  const verifiedAt = ingest?.lastSuccess ? Date.parse(coverage?.verifiedAt ?? '') : null;
  if (typeof ready !== 'boolean' || typeof coverage?.stale !== 'boolean' || !ingest || Number.isNaN(verifiedAt)) throw new Error('The health answer is not from the Justup API');
  const version = await read(`${origin}/api/v1/version`, request);
  if (!version.ok) throw new Error(`The version request was answered with ${version.status}`);
  return { site: origin, host: (await version.json()).origin, ready, paused: coverage.stale, outdated: coverage.current === false, lastRun: ingest.lastRun, verifiedAt };
}

export function describeHealth({ site, host, ready, paused, outdated, lastRun, verifiedAt }, now = Date.now()) {
  const age = verifiedAt === null ? null : now - verifiedAt, problems = [];
  if (typeof host !== 'string') problems.push('The host does not name its address, so it was not compared with the site.');
  else if (host !== site) problems.push(`The site is at ${site}, but the host has the address ${host} (JUSTUP_ORIGIN): every change a reader makes is refused.`);
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (age === null) problems.push('No sweep was accepted yet.');
  if (paused) problems.push('Listings are paused.');
  else if (outdated) problems.push('Listings are no longer current: no newer sweep was accepted in time.');
  return { healthy: !problems.length, lastSweepAgeMinutes: age === null ? null : Math.floor(age / 60_000), problems };
}
