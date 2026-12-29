// Keeps tests on this machine. Loaded before anything else, it refuses every connection, datagram and name lookup outside
// loopback, in this process, its threads and each Node process started from it. There is no list of allowed hosts: a test
// that needs one uses a local server or a passed-in function instead. Each attempt is also written to a file that the test
// runners read, so a test whose code swallows the error fails too.
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';

const ROOT = fileURLToPath(new URL('../', import.meta.url)), OPTION = `--require=${JSON.stringify(fileURLToPath(import.meta.url))}`, KEY = Symbol.for('justup.stay-local');
const TEST_LINE = /((?:server|deploy|web|tests)\/[^\s():?]+\.(?:test|spec)\.(?:mjs|ts))[^\s():]*:(\d+)/u;

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8); loopback.addAddress('0.0.0.0');
loopback.addAddress('::1', 'ipv6'); loopback.addAddress('::', 'ipv6');
export function isLocal(host) {
  const name = String(host).toLowerCase().replace(/^\[|\]$/gu, ''), family = net.isIP(name);
  if (globalThis[KEY].asUnit) return name === '127.0.0.1';
  return family ? loopback.check(name, `ipv${family}`) : name === 'localhost' || name.endsWith('.localhost');
}

// A runner that knows which test runs can say so. Otherwise it is the file.
export const nameTests = name => { globalThis[KEY].name = name; };
const currentTest = () => globalThis[KEY].name?.() ?? globalThis[KEY].test;

export function record(host, test = currentTest()) {
  // A child that may not write files is refused all the same.
  try { appendFileSync(globalThis[KEY].log, `${JSON.stringify({ host: String(host), test })}\n`); } catch (error) { if (error.code !== 'ERR_ACCESS_DENIED') throw error; }
}

function refusal(host, what = `reach ${host}, which is not on this machine`) {
  // The line of the test when it is on the stack, else its file, which a child process gets from its parent.
  const line = TEST_LINE.exec(new Error().stack), where = line ? `${line[1]}:${line[2]}` : currentTest();
  record(host, where);
  return Object.assign(new Error(`A test tried to ${what} (${where}).`), { code: 'ERR_NOT_LOCAL', host: String(host), test: where });
}

// The variables that make a Node process started from here load this module, with the same file for attempts and the name
// of the test. `--require` loads it before the first line of a thread too, which `--import` does not.
function variables(env) {
  const { log, asUnit } = globalThis[KEY], before = env.NODE_OPTIONS ?? '';
  return { NODE_OPTIONS: before.includes(OPTION) ? before : `${OPTION} ${before}`.trim(), JUSTUP_STAY_LOCAL: JSON.stringify({ log, asUnit, test: currentTest() }) };
}

function guardConnections() {
  const { connect } = net.Socket.prototype;
  net.Socket.prototype.connect = function guarded(...args) {
    // Node passes its own calls on as one list of arguments.
    const [first, second] = Array.isArray(args[0]) ? args[0] : args;
    const options = first !== null && typeof first === 'object' ? first : typeof first === 'string' && !/^\d+$/u.test(first) ? { path: first } : { host: typeof second === 'string' ? second : undefined };
    const { host = 'localhost' } = options;
    if (options.path || isLocal(host)) return connect.apply(this, args);
    // A caller with its own lookup may lead a made-up name to a local server; the address decides.
    if (typeof options.lookup === 'function' && !net.isIP(options.host) && !options.lookup[KEY]) {
      const lookup = (host, settings, done) => options.lookup(host, settings, (error, address, family) => {
        const found = error ? [] : [address].flat().map(entry => entry?.address ?? entry), away = found.find(entry => !isLocal(entry));
        if (away === undefined) done(error, address, family); else done(refusal(`${host} (${away})`));
      });
      lookup[KEY] = true;
      const guardedOptions = { ...options, lookup };
      if (Array.isArray(args[0])) { args[0][0] = guardedOptions; return connect.apply(this, args); }
      return connect.call(this, guardedOptions, ...args.slice(1));
    }
    const error = refusal(host);
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

function guardLookups() {
  const names = Object.keys(dns.Resolver.prototype).concat(Object.getOwnPropertyNames(dns.Resolver.prototype)).filter(name => /^(?:resolve|reverse)/u.test(name));
  const guard = (target, name, answer) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    target[name] = function guarded(host, ...rest) {
      return !host || isLocal(host) || name === 'lookup' && net.isIP(host) ? original.call(this, host, ...rest) : answer(refusal(host), rest);
    };
  };
  const byCallback = (error, rest) => { process.nextTick(rest.at(-1), error); }, byPromise = error => Promise.reject(error);
  for (const name of new Set(['lookup', 'lookupService', ...names])) {
    guard(dns, name, byCallback); guard(dns.promises, name, byPromise);
    if (name.startsWith('lookup')) continue;
    guard(dns.Resolver.prototype, name, byCallback); guard(dns.promises.Resolver.prototype, name, byPromise);
  }
}

function guardDatagrams() {
  const { send, connect } = dgram.Socket.prototype;
  const refuse = (socket, host, rest) => { const error = refusal(host), done = rest.at(-1); process.nextTick(() => { if (typeof done === 'function') done(error); else socket.emit('error', error); }); };
  dgram.Socket.prototype.send = function guarded(message, ...rest) {
    const host = rest.find(value => typeof value === 'string');
    return host === undefined || isLocal(host) ? send.call(this, message, ...rest) : refuse(this, host, rest);
  };
  dgram.Socket.prototype.connect = function guarded(port, ...rest) {
    const [host] = rest;
    return typeof host !== 'string' || isLocal(host) ? connect.call(this, port, ...rest) : refuse(this, host, rest);
  };
}

// What a program that is not Node reaches cannot be seen, so none may start where only the unit's address is allowed.
function refuseProgram(file) { if (globalThis[KEY].asUnit) throw refusal(`the program ${file}`, `start the program ${file}`); }

// Tests often start a child with an environment of its own, which would drop the option.
function guardChildren() {
  const { spawn } = childProcess.ChildProcess.prototype;
  childProcess.ChildProcess.prototype.spawn = function guarded(options) {
    refuseProgram(options.file);
    const env = Object.fromEntries((options.envPairs ?? []).map(pair => { const at = pair.indexOf('=', 1); return [pair.slice(0, at), pair.slice(at + 1)]; }));
    return spawn.call(this, { ...options, envPairs: Object.entries({ ...env, ...variables(env) }).map(([name, value]) => `${name}=${value}`) });
  };
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const original = childProcess[name];
    childProcess[name] = (command, ...rest) => {
      refuseProgram(command);
      const at = rest.findIndex(value => value !== null && typeof value === 'object' && !Array.isArray(value)), options = at < 0 ? {} : rest[at], env = options.env ?? process.env;
      return original(command, ...rest.filter(value => Array.isArray(value)), { ...options, env: { ...env, ...variables(env) } });
    };
  }
}

// A thread with an environment and options of its own would drop the option too.
function guardThreads() {
  const { Worker, SHARE_ENV } = workerThreads;
  workerThreads.Worker = class extends Worker {
    constructor(file, options = {}) {
      const { env } = options;
      super(file, env && env !== SHARE_ENV ? { ...options, env: { ...env, ...variables(env) } } : options);
    }
  };
}

const read = log => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
// Every refused attempt so far, in this process and those that share its file.
export const attempts = () => read(globalThis[KEY].log);
export const describe = found => found.map(({ host, test }) => `  ${host} (${test})`).join('\n');

// Runs `use` with a file of its own and returns what was refused. `asUnit` allows what the unit of the
// API allows, 127.0.0.1 alone, and no child process.
export async function attemptsDuring(use, { asUnit = false } = {}) {
  const state = globalThis[KEY], { log } = state, directory = mkdtempSync(join(tmpdir(), 'justup-stay-local-'));
  Object.assign(state, { log: join(directory, 'attempts'), asUnit }); appendFileSync(state.log, '');
  Object.assign(process.env, variables(process.env));
  try { await use(); return attempts(); } finally { Object.assign(state, { log, asUnit: false }); Object.assign(process.env, variables(process.env)); rmSync(directory, { recursive: true, force: true }); }
}

// A process loads this module more than once when several options or imports name it.
if (!globalThis[KEY]) {
  const given = JSON.parse(process.env.JUSTUP_STAY_LOCAL ?? '{}'), own = given.log ? null : mkdtempSync(join(tmpdir(), 'justup-stay-local-')), log = given.log ?? join(own, 'attempts');
  const started = process.argv[1] ? relative(ROOT, process.argv[1]) : '';
  const test = /\.(?:test|spec)\.\w+$/u.test(started) ? started : given.test || started || 'no test file';
  globalThis[KEY] = { log, test, option: OPTION, asUnit: given.asUnit === true };
  if (own) { appendFileSync(log, ''); process.on('exit', () => rmSync(own, { recursive: true, force: true })); }
  guardConnections(); guardLookups(); guardDatagrams(); guardChildren(); guardThreads();
  syncBuiltinESMExports();
  Object.assign(process.env, variables(process.env));
}
