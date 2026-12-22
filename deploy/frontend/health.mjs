// Reads the public health answer of the site and names what an operator has to act on.
import { SWEEP_TTL_MS } from '../../server/feed.mjs';

export { SWEEP_TTL_MS };

// An API that is up but not ready answers 503 with the same body.
export async function readHealth(origin, request = fetch) {
  const response = await request(`${origin}/api/v1/health`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (![200, 503].includes(response.status) || !/^application\/json\b/u.test(response.headers.get('Content-Type') ?? '')) throw new Error(`The health request was answered with ${response.status}`);
  const { ready, coverage, ingest } = await response.json();
  if (typeof ready !== 'boolean' || typeof coverage?.stale !== 'boolean' || !ingest) throw new Error('The health answer is not from the Justup API');
  return { ready, paused: coverage.stale, lastRun: ingest.lastRun, lastAcceptedAt: ingest.lastSuccess ? Date.parse(ingest.lastSuccess.finishedAt) : null };
}

export function describeHealth({ ready, paused, lastRun, lastAcceptedAt }, now = Date.now()) {
  const age = lastAcceptedAt === null ? null : now - lastAcceptedAt, problems = [];
  if (!ready) problems.push('The API or the runner is not ready.');
  if (lastRun?.status === 'failed') problems.push(`The last ingest run failed: ${lastRun.error}`);
  if (age === null) problems.push('No sweep was accepted yet.');
  else if (age >= SWEEP_TTL_MS) problems.push(`The last accepted sweep is older than ${SWEEP_TTL_MS / 3_600_000} hours.`);
  if (paused) problems.push('Listings are paused.');
  return { healthy: !problems.length, lastSweepAgeMinutes: age === null ? null : Math.floor(age / 60_000), problems };
}
