// The Claude Code adapter against a fake `claude` executable: arguments,
// environment, stream parsing, tool and output checks, size caps, and the
// process-group kill on abort and deadline. Server CI lane; no binary, key or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { CLAUDE_CODE_MIN_VERSION, claudeArguments, createClaudeCodeAdapter, SEARCH_RESULTS_MAX, searchResult } from './harness-claude-code.mjs';
import { createHarness } from './harness.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { readModelLimits } from './anthropic.mjs';

const KEY = 'sk-test-0123456789abcdefghij';
const MODEL = 'claude-haiku-5-5';
const schema = JSON.parse(readFileSync(new URL('./model-schemas/company-discovery.schema.json', import.meta.url), 'utf8'));
const discovered = { status: 'discovered_domain', domain: 'acme.com', sourceUrls: ['https://acme.com/'], clarification: null };
const modelUsage = (extra = {}) => ({ [MODEL]: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 100, cacheCreationInputTokens: 50, webSearchRequests: 1, costUSD: 9, ...extra } });

// The fake binary: answers --version, records what it was given, then plays the
// scenario in scenario.json next to it. The scenario lists stdout events, or a
// named behaviour.
const FAKE = `
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const dir=path.dirname(process.argv[1]),scenario=JSON.parse(fs.readFileSync(path.join(dir,'scenario.json'),'utf8'));
if(process.argv[2]==='--version'){process.stdout.write((scenario.version??'2.1.337')+' (Claude Code)\\n');process.exit(0);}
let stdin='';process.stdin.on('data',c=>stdin+=c).on('end',()=>{
  fs.writeFileSync(path.join(dir,'call.json'),JSON.stringify({argv:process.argv.slice(2),env:process.env,cwd:process.cwd(),stdin,pid:process.pid}));
  if(scenario.behaviour==='hang'){
    for(const event of scenario.events??[])process.stdout.write(JSON.stringify(event)+'\\n');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    fs.writeFileSync(path.join(dir,'pids.json'),JSON.stringify([process.pid,child.pid]));
    process.on('SIGTERM',()=>{});setInterval(()=>{},1000);return;
  }
  if(scenario.behaviour==='flood'){process.stdout.write('x'.repeat(300000));return;}
  if(scenario.behaviour==='stderr'){process.stderr.write('e'.repeat(20000));setTimeout(()=>{},2000);return;}
  for(const event of scenario.events)process.stdout.write(JSON.stringify(event)+'\\n');
  process.exitCode=scenario.exitCode??0;
});
`;

function init(tools = ['StructuredOutput', 'WebSearch'], extra = {}) {
  return { type: 'system', subtype: 'init', tools, mcp_servers: [], model: MODEL, apiKeySource: 'ANTHROPIC_API_KEY', ...extra };
}
const toolUse = (name) => ({ type: 'assistant', parent_tool_use_id: null, message: { model: MODEL, content: [{ type: 'tool_use', id: `toolu_${name}`, name, input: {} }] } });
function result(extra = {}) {
  return { type: 'result', subtype: 'success', is_error: false, permission_denials: [], structured_output: discovered,
    usage: { server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } }, modelUsage: modelUsage(), ...extra };
}
const success = (extra = {}, tools) => [init(tools), toolUse('WebSearch'), toolUse('StructuredOutput'), result(extra)];

function binary(t, scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'justup-fake-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude');
  writeFileSync(executable, `#!${process.execPath}\n${FAKE}`);
  chmodSync(executable, 0o755);
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenario));
  const temp = mkdtempSync(join(tmpdir(), 'justup-claude-root-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { executable, temp, call: () => existsSync(join(dir, 'call.json')) ? JSON.parse(readFileSync(join(dir, 'call.json'), 'utf8')) : null,
    pids: () => JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8')), pidsReady: () => existsSync(join(dir, 'pids.json')) };
}
function adapterFor(t, scenario, options = {}) {
  const fake = binary(t, scenario);
  return { ...fake, adapter: createClaudeCodeAdapter({ executable: fake.executable, apiKey: KEY, tempRoot: fake.temp, ...options }) };
}
function request(extra = {}) {
  return { workload: 'company_resolution', stage: 'web_discovery', model: MODEL, system: 'Find the company.', input: '{"input":"Acme"}', schema,
    maxWebSearchCalls: 1, maxOutputTokens: 1024, budgetNanodollars: 150_000_000, timeoutMs: 10_000, ...extra };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a successful run returns the structured output, per-model usage and tool calls', async (t) => {
  const { adapter, call, temp } = adapterFor(t, { events: success() });
  assert.equal(adapter.version, 'claude-code-2.1.337');
  const outcome = await adapter.execute(request());
  assert.deepEqual(outcome.data, discovered);
  assert.deepEqual(outcome.usage, { [MODEL]: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 50, webSearches: 1 } });
  assert.deepEqual(outcome.toolCalls, { WebSearch: 1 });
  assert.equal(call().stdin, '{"input":"Acme"}');
  assert.deepEqual(readdirSync(temp), [], 'the per-invocation home, tmp and working directories are removed');
});

test('the arguments allow only WebSearch, never WebFetch, and run with a fresh configuration', async (t) => {
  const { adapter, call } = adapterFor(t, { events: success() });
  await adapter.execute(request());
  const { argv, cwd } = call(), flag = (name) => argv[argv.indexOf(name) + 1];
  assert.equal(flag('--tools'), 'WebSearch'); assert.equal(flag('--allowedTools'), 'WebSearch');
  assert.ok(!argv.some((arg) => /WebFetch/u.test(arg)));
  assert.equal(flag('--permission-mode'), 'dontAsk'); assert.equal(flag('--model'), MODEL); assert.equal(flag('--output-format'), 'stream-json');
  assert.equal(flag('--setting-sources'), ''); assert.equal(flag('--max-turns'), '4'); assert.equal(flag('--max-budget-usd'), '0.1500');
  for (const name of ['--safe-mode', '--print', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(argv.includes(name), name);
  assert.equal(JSON.parse(flag('--json-schema')).$schema, undefined);
  assert.match(cwd, /justup-claude-/u);
  const grounded = claudeArguments({ model: MODEL, system: 's', schema, maxWebSearchCalls: 0, maxTurns: 4, budgetUsd: '0.0100' });
  assert.equal(grounded[grounded.indexOf('--tools') + 1], ''); assert.ok(!grounded.includes('--allowedTools'));
});

test('the environment holds only the allowlisted variables', async (t) => {
  process.env.JUSTUP_TEST_SECRET = 'must-not-leak';
  t.after(() => { delete process.env.JUSTUP_TEST_SECRET; });
  const { adapter, call } = adapterFor(t, { events: success() });
  await adapter.execute(request());
  const { env } = call();
  // The OS and the block on other machines (scripts/stay-local.mjs) add entries to a child's environment; none come from the runner.
  assert.equal(env.NODE_OPTIONS, globalThis[Symbol.for('justup.stay-local')]?.option);
  const ours = Object.keys(env).filter((key) => !['__CF_USER_TEXT_ENCODING', 'NODE_OPTIONS', 'JUSTUP_STAY_LOCAL'].includes(key)).sort();
  assert.deepEqual(ours, ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_MAX_RETRIES',
    'CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION', 'CLAUDE_CONFIG_DIR', 'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY', 'DISABLE_UPDATES', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
  assert.equal(env.ANTHROPIC_API_KEY, KEY); assert.equal(env.PATH, '/usr/bin:/bin'); assert.equal(env.HOME, env.CLAUDE_CONFIG_DIR);
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '1024'); assert.equal(env.CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION, '1');
});

test('a string "null" where the schema allows null is read as null', async (t) => {
  const { adapter } = adapterFor(t, { events: success({ structured_output: { ...discovered, clarification: 'null' } }) });
  assert.equal((await adapter.execute(request())).data.clarification, null);
});

test('a missing structured output, an error result or the wrong key source fail', async (t) => {
  for (const [events, code] of [
    [success({ structured_output: undefined }), 'invalid_output'],
    [[init(), result({ is_error: true, subtype: 'error_max_turns' })], 'invalid_output'],
    [[init(), result({ is_error: true, api_error_status: 401, modelUsage: {} })], 'provider_auth'],
    [[init(), result({ is_error: true, api_error_status: 429, modelUsage: {} })], 'provider_rate_limited'],
    [[init(['StructuredOutput', 'WebSearch'], { apiKeySource: 'none' }), result()], 'dependency_unavailable'],
    [[init(), toolUse('StructuredOutput')], 'invalid_output'],
  ]) {
    const { adapter } = adapterFor(t, { events });
    await assert.rejects(() => adapter.execute(request()), { code }, JSON.stringify(events.at(-1)).slice(0, 80));
  }
});

test('permission denials, a tool other than WebSearch, an extra WebSearch call or search, or an offered tool all fail', async (t) => {
  for (const [events, code] of [
    [success({ permission_denials: [{ tool_name: 'WebSearch' }] }), 'tool_not_allowed'],
    [[init(), toolUse('Bash'), result()], 'tool_not_allowed'],
    [[init(), toolUse('WebFetch'), result()], 'tool_not_allowed'],
    [[init(), toolUse('WebSearch'), toolUse('WebSearch'), result()], 'tool_limit'],
    [success({ modelUsage: modelUsage({ webSearchRequests: 9 }) }), 'tool_limit'],
    [success({ usage: { server_tool_use: { web_fetch_requests: 1 } } }), 'tool_not_allowed'],
    [[init(['StructuredOutput', 'WebSearch', 'WebFetch']), result()], 'tool_not_allowed'],
    [[init(['StructuredOutput', 'WebSearch'], { mcp_servers: [{ name: 'x' }] }), result()], 'tool_not_allowed'],
    [[init(['StructuredOutput', 'WebSearch'], { mcp_servers: undefined }), result()], 'tool_not_allowed'],
    [[result()], 'tool_not_allowed'],
    [[toolUse('WebSearch')], 'tool_not_allowed'],
  ]) {
    const { adapter } = adapterFor(t, { events });
    await assert.rejects(() => adapter.execute(request()), { code });
  }
  const { adapter } = adapterFor(t, { events: [init(['StructuredOutput']), toolUse('WebSearch'), result()] });
  await assert.rejects(() => adapter.execute(request({ maxWebSearchCalls: 0 })), { code: 'tool_limit' });
});

test('stdout and stderr are capped', async (t) => {
  for (const behaviour of ['flood', 'stderr']) {
    const { adapter } = adapterFor(t, { behaviour });
    await assert.rejects(() => adapter.execute(request()), { code: 'output_limit' });
  }
});

test('abort and the deadline kill the whole process group and leave no child', async (t) => {
  for (const stop of ['abort', 'deadline']) {
    const { adapter, pids, pidsReady, temp } = adapterFor(t, { behaviour: 'hang' });
    const controller = new AbortController();
    const running = adapter.execute(request({ signal: controller.signal, timeoutMs: stop === 'deadline' ? 1500 : 30_000 }));
    while (!pidsReady()) await new Promise((resolve) => setTimeout(resolve, 20));
    if (stop === 'abort') controller.abort();
    await assert.rejects(running, { code: 'task_timeout' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const pid of pids()) assert.equal(alive(pid), false, `${stop}: ${pid} survived`);
    assert.deepEqual(readdirSync(temp), []);
  }
});

test('the run settles even when the killed process never reports closing, and its files are removed', async (t) => {
  // A spawn whose close event is never delivered, as when a descendant holds the pipes.
  const silentClose = (...args) => {
    const child = spawn(...args), once = child.once.bind(child);
    child.once = (name, listener) => (name === 'close' ? child : once(name, listener));
    return child;
  };
  const { adapter, pids, pidsReady, temp } = adapterFor(t, { behaviour: 'hang' }, { spawnImpl: silentClose });
  const controller = new AbortController();
  const running = adapter.execute(request({ signal: controller.signal, timeoutMs: 30_000 }));
  while (!pidsReady()) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(running, { code: 'task_timeout' });
  for (const pid of pids()) assert.equal(alive(pid), false);
  assert.deepEqual(readdirSync(temp), []);
});

test('composition fails closed with a clear error without a usable binary', (t) => {
  for (const executable of [undefined, '', 'claude', '/nonexistent/claude']) {
    assert.throws(() => createClaudeCodeAdapter({ executable, apiKey: KEY }), /Claude Code executable is not configured/u);
  }
  const old = binary(t, { version: '2.1.143' });
  assert.throws(() => createClaudeCodeAdapter({ executable: old.executable, apiKey: KEY, tempRoot: old.temp }), new RegExp(`${CLAUDE_CODE_MIN_VERSION.replaceAll('.', '\\.')} or newer`, 'u'));
  const fine = binary(t, { events: [] });
  assert.throws(() => createClaudeCodeAdapter({ executable: fine.executable, apiKey: '', tempRoot: fine.temp }), TypeError);
});

function harnessFor(t, scenario, limits = readModelLimits({}), shared = null) {
  const db = shared?.db ?? new DatabaseSync(':memory:'); if (!shared) t.after(() => db.close());
  const ledger = shared?.ledger ?? createSpendLedger({ db, limits: { anthropic: limits } });
  const fake = adapterFor(t, scenario);
  return { ...fake, db, ledger, harness: createHarness({ ledger, adapter: fake.adapter }) };
}
const task = (extra = {}) => ({ workload: 'company_resolution', stage: 'web_discovery', system: 'Find the company.', input: { input: 'Acme' }, schema,
  webSearch: { maxUses: 1 }, maxOutputTokens: 1024, timeoutMs: 10_000, ...extra });
const spent = (db) => db.prepare("SELECT coalesce(sum(settled_nano),0) settled, coalesce(sum(reserved_nano),0) reserved FROM justup_model_spend WHERE scope='app'").get();

test('through the harness, cost comes from tokens at our prices and settles the reservation', async (t) => {
  const { harness, db } = harnessFor(t, { events: success() });
  const answer = await harness.run(task());
  // 1000 in at 100, 200 out at 500, 100 cache reads at 10, 50 cache writes at 125, one search at 10,000,000.
  assert.equal(answer.costNanodollars, 100_000 + 100_000 + 1000 + 6250 + 10_000_000);
  assert.deepEqual(answer.usage, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 50 });
  assert.equal(answer.webSearches, 1); assert.equal(answer.toolCalls, 1); assert.equal(answer.model, MODEL);
  assert.deepEqual({ ...spent(db) }, { settled: answer.costNanodollars, reserved: 0 });
});

test('through the harness, a ledger refusal starts no process and a run without usage keeps its reservation', async (t) => {
  const limits = readModelLimits({});
  const refused = harnessFor(t, { events: success() }, { ...limits, workloadDailyNanodollars: { ...limits.workloadDailyNanodollars, company_resolution: 1000 } });
  await assert.rejects(() => refused.harness.run(task()), { code: 'budget_exhausted' });
  assert.equal(refused.call(), null);
  const lost = harnessFor(t, { events: [init(), toolUse('WebSearch')], exitCode: 1 });
  await assert.rejects(() => lost.harness.run(task()), { code: 'provider_unavailable' });
  const { settled, reserved } = spent(lost.db);
  assert.equal(reserved, 0); assert.ok(settled > 100_000_000, 'an announced WebSearch call settles at its whole search bound');
  const early = harnessFor(t, { events: [init()], exitCode: 1 });
  await assert.rejects(() => early.harness.run(task()), (error) => error.code === 'provider_unavailable' && error.spent.costNanodollars === spent(early.db).settled);
  assert.ok(spent(early.db).settled > 0 && spent(early.db).settled < 10_000_000, 'without a WebSearch call, only the main requests count');
});

const account = { scope: 'account', id: 'reader' };
const status = (ledger) => ledger.status('anthropic', 'company_resolution');

test('with default limits, a discovery stopped mid-search leaves company research open to others; its account waits for the next day', async (t) => {
  const first = harnessFor(t, { behaviour: 'hang', events: [init(), toolUse('WebSearch')] });
  const controller = new AbortController();
  const running = first.harness.run(task({ subject: account, signal: controller.signal }));
  while (!first.pidsReady()) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(running, (error) => error.code === 'task_timeout' && error.spent.costNanodollars > 100_000_000);
  for (const pid of first.pids()) assert.equal(alive(pid), false);
  // The stopped run settles at its whole search bound, so a second worst-case discovery no longer fits this account's day.
  const again = harnessFor(t, { events: success() }, undefined, first);
  await assert.rejects(() => again.harness.run(task({ subject: account })), { code: 'budget_exhausted', scope: 'account' });
  assert.equal(again.call(), null);
  const other = harnessFor(t, { events: success() }, undefined, first);
  assert.deepEqual((await other.harness.run(task({ subject: { scope: 'account', id: 'another-reader' } }))).data, discovered);
  assert.equal(status(first.ledger).available, true);
});

test('an API refusal without usage costs nothing; a rejected key or an exhausted provider limit halts the provider', async (t) => {
  for (const [api, code, halts] of [[{ api_error_status: 429 }, 'provider_rate_limited', false], [{ api_error_status: 401 }, 'provider_auth', true],
    [{ api_error_status: 400, result: 'Your credit balance is too low' }, 'provider_limit', true]]) {
    const { harness, db, ledger } = harnessFor(t, { events: [init(), result({ is_error: true, ...api, modelUsage: undefined })] });
    await assert.rejects(() => harness.run(task({ subject: account })), (error) => error.code === code && error.spent.costNanodollars === 0);
    assert.deepEqual({ ...spent(db) }, { settled: 0, reserved: 0 });
    assert.deepEqual(status(ledger), halts ? { available: false, reason: 'budget_halted' } : { available: true, reason: null });
  }
});

test('a refusal or an empty usage report after the model has answered settles at the bound, not at zero', async (t) => {
  for (const events of [[init(), toolUse('WebSearch'), result({ is_error: true, api_error_status: 429, modelUsage: undefined })],
    [init(), toolUse('WebSearch'), result({ is_error: true, api_error_status: 429, modelUsage: {} })],
    [init(), toolUse('WebSearch'), toolUse('StructuredOutput'), result({ modelUsage: {} })]]) {
    const { harness, db } = harnessFor(t, { events });
    await assert.rejects(() => harness.run(task({ subject: account })), (error) => error.spent.costNanodollars > 100_000_000);
    assert.ok(spent(db).settled > 100_000_000, 'an announced WebSearch call counts in full');
  }
  const { harness, db } = harnessFor(t, { events: [init(), result({ is_error: true, api_error_status: 429, modelUsage: {} })] });
  await assert.rejects(() => harness.run(task()), { code: 'provider_rate_limited' });
  assert.equal(spent(db).settled, 0);
});

test('through the harness, output off the schema fails after settling to actual usage', async (t) => {
  const { harness, db } = harnessFor(t, { events: success({ structured_output: { ...discovered, domain: 7 } }) });
  await assert.rejects(() => harness.run(task()), (error) => error.code === 'invalid_output' && error.issues.length > 0 && error.spent.costNanodollars > 0);
  assert.equal(spent(db).settled, 100_000 + 100_000 + 1000 + 6250 + 10_000_000);
  await assert.rejects(() => harness.run(task({ input: { text: 'x'.repeat(24_576) } })), { code: 'invalid_request' });
  await assert.rejects(() => harness.run(task({ webSearch: { maxUses: 3 } })), { code: 'invalid_request' });
});

test('a WebSearch result gives its query and the addresses found, bounded; other shapes give nothing', () => {
  const link = (n) => ({ title: `Result ${n}`, url: `https://site-${n}.example/` });
  assert.deepEqual(searchResult({ query: 'Acme', results: [{ tool_use_id: 'srvtoolu_1', content: [link(1), { url: 'https://bare.example/' }, { title: 'no address' }] }, 'The model text.'], durationSeconds: 1 }),
    { query: 'Acme', results: [link(1), { title: '', url: 'https://bare.example/' }] });
  assert.equal(searchResult({ query: 'Acme', results: [{ content: Array.from({ length: 30 }, (_, n) => link(n)) }] }).results.length, SEARCH_RESULTS_MAX);
  for (const value of ['Structured output provided successfully', null, { query: 1, results: [] }, { query: 'Acme' }]) assert.equal(searchResult(value), null);
});
