// The host of the operator's mails with synthetic units, health answers and a fake sender, for tests. Nothing is sent.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from './alert.mjs';

export const MINUTE = 60_000, HOUR = 60 * MINUTE, start = Date.parse('2026-01-01T00:00:00Z');
export const refusal = { event: 'ingest', status: 'failed', error: 'sweep_incomplete', found: 900, refused: { stored: 1000, received: 700, malformed: 0, missing: 290, redated: 10 }, durationMs: 1200, hosts: { 'example.org': 1 } };

// A host with settable unit states, a clock and a mailbox. Everything the notifier keeps is in its files.
export async function host(t) {
  const volume = await mkdtemp(join(tmpdir(), 'justup-alert-test-')); t.after(() => rm(volume, { recursive: true, force: true }));
  await mkdir(join(volume, 'alert'));
  const healthy = () => ({ active: 'active', sub: 'running', restarts: 0 });
  const self = {
    volume, now: start, mails: [], attempts: [], broken: false, silent: false, fresh: false, log: JSON.stringify(refusal), runnerLog: '', events: [], unreadable: false, commands: [], maxDaily: 50, signIn: { enabled: true, resumesAt: null },
    free: { [volume]: 4e9, '/': 20e9 },
    units: { 'justup-preview-api.service': healthy(), 'justup-preview-runner.service': healthy(), 'justup-preview-tunnel.service': healthy(),
      'justup-ingest.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-ingest.timer': { active: 'active', sub: 'waiting', restarts: 0 },
      'justup-backup.service': { active: 'inactive', sub: 'dead', restarts: 0 }, 'justup-backup.timer': { active: 'active', sub: 'waiting', restarts: 0 } },
    health: { ready: true, paused: false, lastRun: { status: 'succeeded' }, acceptedAt: start, changedAt: start, failing: [] },
    async look(minutes = 5) {
      self.now += minutes * MINUTE;
      if (self.fresh) self.health.changedAt = self.now;
      const before = self.mails.length;
      await check({ volume, now: self.now, maxDaily: self.maxDaily, free: path => self.free[path], signIn: async () => self.signIn,
        // The API calls listings current for three hours after the source's last change.
        health: async watcher => { self.named = watcher; return self.health && { watchers: { since: self.apiSince ?? 0, outside: self.outsideSeenAt === 'never' ? null : self.outsideSeenAt ?? self.now, host: self.now }, outdated: self.now - self.health.changedAt >= 3 * HOUR, ...self.health }; }, command: (program, ...args) => {
        self.commands.push([program, ...args]);
        if (self.silent) throw new Error('no answer');
        if (args.includes('--show-cursor')) {
          if (self.unreadable) throw new Error('too long');
          // As journalctl does: a search that finds nothing ends with 1 and need not say where it ended.
          const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3), lines = self.events.map(value => typeof value === 'string' ? value : JSON.stringify(value));
          assert.ok(!option('grep') || !option('lines'), 'Together they reverse the order');
          const found = lines.slice(Number(option('after-cursor') ?? 0)).filter(line => new RegExp(option('grep') ?? '', 'u').test(line)).slice(-(option('lines') ?? Infinity));
          if (option('grep') && !found.length) throw Object.assign(new Error('Nothing matches'), { status: 1, stdout: '-- No entries --\n', stderr: '' });
          const output = found.length ? `${found.join('\n')}\n-- cursor: ${lines.length}\n` : '-- No entries --\n';
          if (output.length > 4 * 1024 * 1024) throw Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS', status: null, stderr: '' });
          return output;
        }
        if (program.endsWith('journalctl')) return args.some(arg => arg.startsWith('--since=')) ? self.runnerLog : self.log;
        return Object.entries(self.units).map(([id, unit]) => `Id=${id}\nActiveState=${unit.active}\nSubState=${unit.sub}\nNRestarts=${unit.restarts}\nResult=${unit.result ?? (unit.active === 'failed' ? 'exit-code' : 'success')}\nExecMainStatus=${unit.status ?? 0}\nExecMainExitTimestampMonotonic=${unit.ended ?? 0}`).join('\n\n');
      }, send: async mail => { self.attempts.push(mail); assert.match(mail.subject, /^Justup: [\x20-\x7e]{1,90}$/u); assert.ok(mail.text.length <= 8000); if (self.broken) throw Object.assign(new Error('down'), { code: 'provider_unavailable' }); self.mails.push(mail); } });
      return self.mails.slice(before);
    },
    sweep(accepted) {
      self.units['justup-ingest.service'] = { active: accepted ? 'inactive' : 'failed', sub: accepted ? 'dead' : 'failed', restarts: 0 };
      self.health.lastRun = { status: accepted ? 'succeeded' : 'failed' };
      if (accepted) self.health.acceptedAt = self.health.changedAt = self.now;
    },
    // A problem that stays away for ninety minutes has ended.
    async ends() { assert.deepEqual(await self.look(), []); return self.look(90); },
  };
  return self;
}
