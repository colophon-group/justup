// What each suite checks to show that it runs where nothing outside this machine can be reached. A suite whose runner was
// started without the block fails here.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import dns, { Resolver, promises } from 'node:dns';
import { createServer, get } from 'node:http';
import { connect } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { promisify } from 'node:util';
import { SHARE_ENV, Worker } from 'node:worker_threads';

// An address for documentation, which no network routes, and a name that cannot exist: harmless even without the block.
const ADDRESS = '192.0.2.1', NAME = 'outside.invalid', refused = host => error => {
  const cause = error?.cause ?? error; assert.equal(cause?.code, 'ERR_NOT_LOCAL', String(error)); assert.match(cause.message, new RegExp(`tried to reach ${host}.*\\(`, 'u')); return true;
};
const failed = emitter => new Promise((resolve, reject) => { emitter.once('error', resolve); emitter.once('connect', () => reject(new Error('Connected'))); });
const answered = call => new Promise(resolve => { call(resolve); });
const LEAVE = `await fetch('http://${ADDRESS}/').then(() => process.exit(3), error => console.log(error.cause.code, error.cause.test));`;

export async function provesTheBlock(file) {
  const block = globalThis[Symbol.for('justup.stay-local')];
  assert.ok(block, 'This runner was started without scripts/stay-local.mjs. Use npm run test:node -- <files>.');
  const { attemptsDuring } = await import('./stay-local.mjs');
  const calls = [
    async () => { for (const url of [`http://${ADDRESS}/`, `https://${NAME}/`]) await assert.rejects(fetch(url), refused(new URL(url).hostname)); },
    async () => { refused(ADDRESS)(await failed(get(`http://${ADDRESS}/`))); refused(NAME)(await failed(connectTls(443, NAME))); refused(ADDRESS)(await failed(connect({ host: ADDRESS, port: 80 }))); },
    async () => { refused(NAME)(await answered(done => dns.lookup(NAME, done))); refused(NAME)(await answered(done => new Resolver().resolve4(NAME, done))); },
    async () => { await assert.rejects(promises.lookup(NAME), refused(NAME)); await assert.rejects(new promises.Resolver().resolveTxt(NAME), refused(NAME)); },
    async () => { const away = connect({ host: NAME, port: 80, lookup: (_host, _options, done) => done(null, [{ address: ADDRESS, family: 4 }]) }); refused(NAME)(await failed(away)); },
    async () => { const socket = dgram.createSocket('udp4'); try { refused(ADDRESS)(await answered(done => socket.send('x', 53, ADDRESS, done))); } finally { socket.close(); } },
  ];
  const found = await attemptsDuring(async () => { for (const call of calls) await call(); });
  assert.deepEqual(found.map(({ host }) => host), [ADDRESS, NAME, ADDRESS, NAME, ADDRESS, NAME, NAME, NAME, NAME, `${NAME} (${ADDRESS})`, ADDRESS]);

  // Children are blocked with the environment they inherit and with one of their own, and so are threads.
  const args = ['--input-type=module', '-e', LEAVE], env = { PATH: process.env.PATH };
  const children = await attemptsDuring(async () => {
    const outputs = [spawnSync(process.execPath, args, { env, encoding: 'utf8' }).stdout, execFileSync(process.execPath, args, { encoding: 'utf8' }),
      (await promisify(execFile)(process.execPath, args, { env })).stdout];
    for (const output of outputs) assert.equal(output, `ERR_NOT_LOCAL ${file}\n`);
    for (const options of [{}, { execArgv: [] }, { env: {} }, { env: {}, execArgv: [] }, { env: SHARE_ENV, execArgv: [] }]) {
      const thread = new Worker(`fetch('http://${ADDRESS}/').catch(error => require('node:worker_threads').parentPort.postMessage(error.cause.code))`, { eval: true, ...options });
      assert.equal(await answered(done => thread.once('message', done)), 'ERR_NOT_LOCAL'); await thread.terminate();
    }
  });
  assert.deepEqual(children.map(({ host }) => host), Array(8).fill(ADDRESS));

  // Local servers stay reachable, also under a made-up name.
  const server = createServer((_request, response) => response.end('here'));
  await answered(done => server.listen(0, '127.0.0.1', done));
  try {
    const { port } = server.address();
    for (const host of ['127.0.0.1', 'localhost']) assert.equal(await (await fetch(`http://${host}:${port}/`)).text(), 'here');
    const named = await answered(done => get({ host: NAME, port, lookup: (_host, options, use) => options.all ? use(null, [{ address: '127.0.0.1', family: 4 }]) : use(null, '127.0.0.1', 4) }, done));
    named.resume(); assert.equal(named.statusCode, 200);
  } finally { server.closeAllConnections(); server.close(); }
}
