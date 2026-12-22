// The ingest units start the real ingest entry point on a non-overlapping schedule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { COMMIT_MARGIN_MS, DEFAULT_RUN_DEADLINE_MS } from '../../server/ingest.mjs';

const read = name => {
  const values = new Map();
  for (const line of readFileSync(new URL(name, import.meta.url), 'utf8').split('\n')) {
    const match = /^([A-Za-z]+)=(.*)$/u.exec(line);
    if (match) values.set(match[1], [...(values.get(match[1]) ?? []), match[2]]);
  }
  return values;
};

test('the timer starts the one-shot service that runs the ingest module', () => {
  const service = read('justup-ingest.service'), timer = read('justup-ingest.timer');
  assert.deepEqual(timer.get('Unit'), ['justup-ingest.service']);
  // Counted from the start of a run, so a long run does not stretch the hour.
  assert.deepEqual([timer.get('OnUnitActiveSec'), timer.get('OnUnitInactiveSec')], [['1h'], undefined]);
  assert.deepEqual(service.get('Type'), ['oneshot']);
  const [command] = service.get('ExecStart'), [directory] = service.get('WorkingDirectory');
  assert.equal(directory, '/srv/justup_preview/current/app');
  assert.match(command, / server\/ingest\.mjs$/u);
  assert.ok(existsSync(new URL('../../server/ingest.mjs', import.meta.url)));
  assert.ok(service.get('Environment').includes('JUSTUP_SHARED_STATE=true'));
});

test('the service cannot reach loopback or private networks, except the local DNS stub', () => {
  const service = read('justup-ingest.service'), [deny] = service.get('IPAddressDeny');
  for (const range of ['localhost', 'link-local', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7']) {
    assert.ok(deny.split(' ').includes(range), range);
  }
  assert.deepEqual(service.get('IPAddressAllow'), ['127.0.0.53/32']);
});

test('the run deadline ends a run before systemd stops it, and the service is confined', () => {
  const service = read('justup-ingest.service'), [timeout] = service.get('TimeoutStartSec');
  const stop = Number(/^(\d+)min$/u.exec(timeout)[1]) * 60_000;
  assert.ok(DEFAULT_RUN_DEADLINE_MS < stop && stop <= DEFAULT_RUN_DEADLINE_MS + 5 * 60_000);
  // The largest window, 2,400 pages at 1.2 seconds, fits with a tenth to spare.
  assert.ok(DEFAULT_RUN_DEADLINE_MS - COMMIT_MARGIN_MS >= 2400 * 1200 * 1.1);
  for (const [name, value] of [['Slice', 'justup-preview.slice'], ['SystemCallFilter', '@system-service'], ['SystemCallArchitectures', 'native'],
    ['RestrictNamespaces', 'yes'], ['ProtectProc', 'invisible'], ['ProcSubset', 'pid'], ['CPUQuota', '50%'], ['Nice', '10']]) {
    assert.deepEqual(service.get(name), [value], name);
  }
});

test('unit and guide name one configuration file, and the ingest does not start without it', () => {
  const path = '/srv/justup_preview/current/config/ingest.env', guide = readFileSync(new URL('README.md', import.meta.url), 'utf8');
  // A dash before the path would let systemd ignore a missing file.
  assert.deepEqual(read('justup-ingest.service').get('EnvironmentFile'), [path]);
  const named = guide.match(/[^\s`=]*ingest\.env/gu);
  assert.ok(named.length > 0);
  assert.deepEqual([...new Set(named)], [path]);
});
