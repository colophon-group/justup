// Claude Code harness adapter: runs one task through the pinned `claude` binary
// in print mode, with structured output and at most the WebSearch tool. Read
// before changing a flag, the environment, the reservation bound or the output
// checks. The runner composes it with the shared ledger (harness.mjs); the
// binary's path comes from configuration, never from PATH.
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { MODELS, ModelError, WEB_SEARCH_NANODOLLARS } from './anthropic.mjs';
import { canonicalEnums } from './model-output.mjs';
import { WEB_SEARCH_TOOL } from './harness.mjs';

// The oldest release whose print mode, tool restriction and output fields this adapter reads.
export const CLAUDE_CODE_MIN_VERSION = '2.1.286';
// The model each workload runs on, and the most model requests one task may make.
export const WORKLOADS = Object.freeze({
  company_resolution: Object.freeze({ model: 'claude-haiku-5-5', maxTurns: 4 }),
});
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';
const MAX_STDOUT_BYTES = 262_144;
const MAX_STDERR_BYTES = 16_384;
const KILL_GRACE_MS = 100;
// How long to wait for the killed process to close before removing its files anyway.
const CLOSE_WAIT_MS = 2000;

// Reservation bound, in tokens. Claude Code adds its own instructions and tool
// definitions to every request. One WebSearch call is a separate request,
// without prompt caching, that may run up to eight server searches, each adding
// its results to that request's context; its answer, at most
// SEARCH_OUTPUT_TOKENS, goes back into the main conversation.
const OVERHEAD_TOKENS = 4096;
const SEARCH_RESULT_TOKENS = 16_384;
const SEARCHES_PER_CALL = 8;
const SEARCH_OUTPUT_TOKENS = 8192;

export const CLAUDE_CODE_PRICES = Object.freeze({ models: MODELS, webSearchNanodollars: WEB_SEARCH_NANODOLLARS });

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const NOT_CONFIGURED = 'The Claude Code executable is not configured: set harness.executable in the runner configuration to the absolute path of the pinned claude binary.';

function versionAtLeast(version, minimum) {
  const a = version.split('.').map(Number), b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

// The child's whole environment: nothing is inherited from the runner.
export function claudeEnvironment({ apiKey, home, tmp, maxOutputTokens, maxWebSearchCalls }) {
  return { ANTHROPIC_API_KEY: apiKey, HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
    DISABLE_UPDATES: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
    CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION: String(maxWebSearchCalls) };
}

// --bare would also drop WebSearch, so --safe-mode, no setting sources and the
// fresh configuration directory keep out hooks, plugins, MCP, skills, CLAUDE.md
// and memory instead. dontAsk refuses every tool not allowed here.
export function claudeArguments({ model, system, schema, maxWebSearchCalls, maxTurns, budgetUsd }) {
  const { $schema, ...outputSchema } = schema;
  return ['--safe-mode', '--setting-sources', '', '--print', '--output-format', 'stream-json', '--verbose',
    '--model', model, '--effort', 'low', '--system-prompt', system, '--json-schema', JSON.stringify(outputSchema),
    '--tools', maxWebSearchCalls > 0 ? WEB_SEARCH_TOOL : '', ...(maxWebSearchCalls > 0 ? ['--allowedTools', WEB_SEARCH_TOOL] : []),
    '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk',
    '--max-turns', String(maxTurns), '--max-budget-usd', budgetUsd];
}

// The provider's error status, as the adapter for plain calls classifies it.
function apiFailure(result) {
  const status = result.api_error_status;
  if (status === 401 || status === 403 || result.api_error === 'no_credential') return 'provider_auth';
  if (status === 429) return 'provider_rate_limited';
  if (status === 400 && /credit balance|usage limit|spend(?:ing)? limit|billing/iu.test(String(result.result ?? ''))) return 'provider_limit';
  return 'provider_unavailable';
}

// Usage that names at least one model; an empty report proves nothing about cost.
const reported = (usage) => (usage && Object.keys(usage).length ? usage : undefined);

function modelUsage(result) {
  if (!plain(result.modelUsage)) return undefined;
  const usage = {};
  for (const [model, row] of Object.entries(result.modelUsage)) {
    if (!plain(row)) return undefined;
    const value = { inputTokens: row.inputTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadInputTokens ?? 0,
      cacheWriteTokens: row.cacheCreationInputTokens ?? 0, webSearches: row.webSearchRequests ?? 0 };
    if (!Object.values(value).every(count)) return undefined;
    usage[model] = value;
  }
  return usage;
}

// A string "null" where the schema allows null: tool-based structured output
// sometimes writes null that way. Enum casing is repaired the same way.
function canonicalNulls(value, schema, root = schema, depth = 0) {
  const resolved = schema?.$ref?.startsWith('#/') ? schema.$ref.slice(2).split('/').reduce((a, k) => a?.[k], root) : schema;
  if (!plain(resolved) || depth > 32) return value;
  if (value === 'null' && (resolved.anyOf ?? []).some((branch) => branch?.type === 'null')) return null;
  if (resolved.anyOf) {
    const branch = resolved.anyOf.find((b) => (b?.type === 'object' && plain(value)) || (b?.type === 'array' && Array.isArray(value)));
    return branch ? canonicalNulls(value, branch, root, depth + 1) : value;
  }
  if (Array.isArray(value) && resolved.items) return value.map((item) => canonicalNulls(item, resolved.items, root, depth + 1));
  if (plain(value) && resolved.properties) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved.properties[k] ? canonicalNulls(v, resolved.properties[k], root, depth + 1) : v]));
  }
  return value;
}

// executable: absolute path of the pinned binary. apiKey: the runner's
// ANTHROPIC_API_KEY. spawnImpl and tempRoot are for tests.
export function createClaudeCodeAdapter({ executable, apiKey, models = {}, tempRoot = tmpdir(), spawnImpl = spawn } = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) throw new Error(NOT_CONFIGURED);
  let meta;
  try { meta = statSync(executable); } catch { throw new Error(NOT_CONFIGURED); }
  if (!meta.isFile() || (meta.mode & 0o111) === 0) throw new Error(NOT_CONFIGURED);
  if (typeof apiKey !== 'string' || apiKey.length < 20 || /\s/u.test(apiKey)) throw new TypeError('An API key is required.');
  if (!plain(models) || Object.entries(models).some(([w, m]) => !Object.hasOwn(WORKLOADS, w) || !Object.hasOwn(MODELS, m))) throw new TypeError('Invalid model configuration.');
  const version = installedVersion(executable, tempRoot);
  const modelFor = (workload) => {
    if (!Object.hasOwn(WORKLOADS, workload)) throw new ModelError('invalid_request');
    return models[workload] ?? WORKLOADS[workload].model;
  };

  // The most one task can cost, in two parts: every main request at its full
  // context and output allowance, and each WebSearch call at its server-search
  // maximum. A run that ends without a usage report is settled at the main
  // part plus one search part per WebSearch call it announced.
  function bounds({ workload, model, system, input, schema, maxWebSearchCalls, maxOutputTokens }) {
    const price = MODELS[model], turns = WORKLOADS[workload].maxTurns;
    const context = Buffer.byteLength(system) + Buffer.byteLength(input) + Buffer.byteLength(JSON.stringify(schema))
      + OVERHEAD_TOKENS + maxWebSearchCalls * SEARCH_OUTPUT_TOKENS;
    const main = turns * context * Math.max(price.input, price.cacheWrite) + turns * maxOutputTokens * price.output;
    const searchContext = Array.from({ length: SEARCHES_PER_CALL + 1 }, (_, i) => OVERHEAD_TOKENS + i * SEARCH_RESULT_TOKENS).reduce((a, b) => a + b, 0);
    const search = searchContext * price.input + SEARCH_OUTPUT_TOKENS * price.output + SEARCHES_PER_CALL * WEB_SEARCH_NANODOLLARS;
    return { main, search };
  }
  function reservation(request) {
    const { main, search } = bounds(request);
    return main + request.maxWebSearchCalls * search;
  }

  function execute(request) {
    const { model, system, input, schema, maxWebSearchCalls, maxOutputTokens, budgetNanodollars, signal, timeoutMs, workload } = request;
    const bound = bounds(request);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new ModelError('task_timeout')); return; }
      let root;
      try {
        root = mkdtempSync(join(tempRoot, 'justup-claude-'));
        for (const [name, mode] of [['home', 0o700], ['tmp', 0o700], ['work', 0o700]]) mkdirSync(join(root, name), { mode });
        // An empty, read-only working directory.
        chmodSync(join(root, 'work'), 0o500);
      } catch { if (root) removeQuietly(root); reject(new ModelError('dependency_unavailable', { usage: {} })); return; }
      const expectedTools = [STRUCTURED_OUTPUT_TOOL, ...(maxWebSearchCalls > 0 ? [WEB_SEARCH_TOOL] : [])].sort().join(',');
      const args = claudeArguments({ model, system, schema, maxWebSearchCalls, maxTurns: WORKLOADS[workload].maxTurns,
        budgetUsd: (Math.ceil(budgetNanodollars / 100_000) / 10_000).toFixed(4) });
      const env = claudeEnvironment({ apiKey, home: join(root, 'home'), tmp: join(root, 'tmp'), maxOutputTokens, maxWebSearchCalls });
      let child, deadline, done = false, closed = false, onClosed = null, stdoutBytes = 0, stderrBytes = 0, buffer = '', initialised = false, answered = false, result = null;
      const decoder = new StringDecoder('utf8'), toolCalls = {}, searchIds = new Set(), searched = [];
      // Stops the whole process group: TERM, then KILL, then a bounded wait for
      // the process to close, then removal of its files. finished always runs, once.
      function kill(finished) {
        let ran = false, waitTimer;
        const end = () => {
          if (ran) return; ran = true; clearTimeout(waitTimer); onClosed = null;
          removeQuietly(root);
          finished();
        };
        if (!child?.pid) { end(); return; }
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
        setTimeout(() => {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
          if (closed) { end(); return; }
          onClosed = end; waitTimer = setTimeout(end, CLOSE_WAIT_MS);
        }, KILL_GRACE_MS);
      }
      // Without a usage report, the most the run can have cost from what the stream showed.
      const spentBound = () => bound.main + (toolCalls[WEB_SEARCH_TOOL] ?? 0) * bound.search;
      // usage: the run's reported usage; without one, the error carries the bound.
      function stop(code, usage) {
        if (done) return; done = true;
        clearTimeout(deadline); signal?.removeEventListener('abort', abort);
        const details = usage ? { usage } : { boundNanodollars: Math.min(spentBound(), budgetNanodollars) };
        kill(() => reject(new ModelError(code, details)));
      }
      const abort = () => stop('task_timeout', result ? reported(modelUsage(result)) : undefined);
      function event(e) {
        if (!plain(e) || typeof e.type !== 'string') return stop('invalid_output');
        if (e.type === 'system' && e.subtype === 'init') {
          if (initialised) return stop('invalid_output');
          initialised = true;
          if (!Array.isArray(e.tools) || [...e.tools].sort().join(',') !== expectedTools || !Array.isArray(e.mcp_servers) || e.mcp_servers.length) return stop('tool_not_allowed');
          if (e.apiKeySource !== 'ANTHROPIC_API_KEY' || e.model !== model) return stop('dependency_unavailable');
          return;
        }
        if (e.type === 'assistant') {
          if (!initialised || e.parent_tool_use_id != null) return stop('tool_not_allowed');
          answered = true;
          for (const block of Array.isArray(e.message?.content) ? e.message.content : []) {
            if (block?.type !== 'tool_use' || block.name === STRUCTURED_OUTPUT_TOOL) continue;
            toolCalls[block.name] = (toolCalls[block.name] ?? 0) + 1;
            if (block.name !== WEB_SEARCH_TOOL) return stop('tool_not_allowed');
            if (toolCalls[block.name] > maxWebSearchCalls) return stop('tool_limit');
            if (typeof block.id === 'string') searchIds.add(block.id);
          }
          return;
        }
        if (e.type === 'user') {
          // The result of a WebSearch call: its query and the addresses found, as the agent saw them.
          const answered = Array.isArray(e.message?.content) && e.message.content.some((block) => block?.type === 'tool_result' && searchIds.has(block.tool_use_id));
          const found = answered ? searchResult(e.tool_use_result) : null;
          if (found && searched.length < maxWebSearchCalls) searched.push(found);
          return;
        }
        if (e.type === 'result') {
          if (result || !initialised) return stop(initialised ? 'invalid_output' : 'tool_not_allowed');
          result = e;
        }
      }
      function finish(code) {
        if (done) return;
        if (!initialised) return stop('tool_not_allowed');
        if (!result) return stop(code === 0 ? 'invalid_output' : 'provider_unavailable');
        const usage = reported(modelUsage(result));
        if (result.is_error !== false || result.subtype !== 'success') {
          const failure = result.subtype === 'success' || result.subtype === 'error_during_execution' ? apiFailure(result) : 'invalid_output';
          // The API refused the first request, so nothing was billed. Once the model has
          // answered, earlier requests may have been, and the run settles at the bound.
          const refused = failure !== 'invalid_output' && (Number.isSafeInteger(result.api_error_status) || result.api_error === 'no_credential');
          return stop(failure, usage ?? (refused && !answered ? {} : undefined));
        }
        if (!usage) return stop('invalid_output');
        if (!Array.isArray(result.permission_denials) || result.permission_denials.length
            || (result.usage?.server_tool_use?.web_fetch_requests ?? 0) !== 0) return stop('tool_not_allowed', usage);
        const searches = Object.values(usage).reduce((n, row) => n + row.webSearches, 0);
        if (searches > (toolCalls[WEB_SEARCH_TOOL] ?? 0) * SEARCHES_PER_CALL) return stop('tool_limit', usage);
        if (!plain(result.structured_output)) return stop('invalid_output', usage);
        done = true; clearTimeout(deadline); signal?.removeEventListener('abort', abort);
        const data = canonicalEnums(canonicalNulls(result.structured_output, schema), schema);
        // The process group goes too, so no descendant outlives the task.
        kill(() => resolve({ data, usage, toolCalls: { ...toolCalls }, searches: searched }));
      }
      try { child = spawnImpl(executable, args, { cwd: join(root, 'work'), env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { removeQuietly(root); reject(new ModelError('dependency_unavailable', { usage: {} })); return; }
      signal?.addEventListener('abort', abort, { once: true });
      deadline = setTimeout(abort, timeoutMs);
      // A binary that could not start ran nothing.
      child.once('error', () => stop('dependency_unavailable', child.pid ? undefined : {}));
      child.stdout.on('data', (chunk) => {
        if (done) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) return stop('output_limit');
        buffer += decoder.write(chunk);
        let end;
        while (!done && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          let parsed;
          try { parsed = JSON.parse(line); } catch { return stop('invalid_output'); }
          event(parsed);
        }
      });
      child.stderr.on('data', (chunk) => { stderrBytes += chunk.length; if (stderrBytes > MAX_STDERR_BYTES) stop('output_limit'); });
      child.stdin.on('error', () => { /* the close path decides the failure */ });
      child.stdin.end(input);
      child.once('close', (code) => {
        closed = true;
        if (onClosed) { onClosed(); return; }
        if (done) return;
        buffer += decoder.end();
        if (buffer.trim()) { try { event(JSON.parse(buffer)); } catch { return stop('invalid_output'); } }
        finish(code);
      });
    });
  }
  return { version: `claude-code-${version}`, prices: CLAUDE_CODE_PRICES, modelFor, reservation, execute };
}

// {query, results:[{title, url}]} from a WebSearch tool result, bounded, or null for any other shape. Claude Code
// reports {query, results:[{tool_use_id, content:[{title, url}]} or the model's text], durationSeconds}.
export const SEARCH_RESULTS_MAX = 20;
export function searchResult(value) {
  if (!plain(value) || typeof value.query !== 'string' || !Array.isArray(value.results)) return null;
  const results = [];
  for (const part of value.results) {
    if (!plain(part) || !Array.isArray(part.content)) continue;
    for (const link of part.content) {
      if (results.length === SEARCH_RESULTS_MAX) break;
      if (plain(link) && typeof link.url === 'string' && link.url.length <= 2048)
        results.push({ title: typeof link.title === 'string' ? link.title.slice(0, 300) : '', url: link.url });
    }
  }
  return { query: value.query.slice(0, 500), results };
}

// Removal never throws: a leftover directory must not leave a task unsettled.
function removeQuietly(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* left for the temporary-directory cleanup */ }
}

// Fails closed: an unreadable or older binary stops composition with a clear error.
function installedVersion(executable, tempRoot) {
  const home = mkdtempSync(join(tempRoot, 'justup-claude-version-'));
  try {
    const output = execFileSync(executable, ['--version'], { env: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: '/usr/bin:/bin', DISABLE_UPDATES: '1',
      DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, cwd: home, encoding: 'utf8', timeout: 15_000, maxBuffer: 4096,
    stdio: ['ignore', 'pipe', 'ignore'] });
    const version = /^(\d+\.\d+\.\d+) \(Claude Code\)/u.exec(output.trim())?.[1];
    if (!version || !versionAtLeast(version, CLAUDE_CODE_MIN_VERSION)) throw new Error('old');
    return version;
  } catch {
    throw new Error(`The configured Claude Code executable did not report version ${CLAUDE_CODE_MIN_VERSION} or newer.`);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
