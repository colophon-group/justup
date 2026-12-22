// Runs a real Claude Code binary through the adapter against a fake Messages API on 127.0.0.1: no key, no spend,
// no other machine. Set JUSTUP_CLAUDE_CODE_PATH to the binary to run it; without it the test is skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from './harness-claude-code.mjs';

const executable = process.env.JUSTUP_CLAUDE_CODE_PATH;
const schema = JSON.parse(readFileSync(new URL('./model-schemas/company-discovery.schema.json', import.meta.url), 'utf8'));
const DISCOVERED = { status: 'discovered_domain', domain: 'acme.example', sourceUrls: ['https://acme.example/'], clarification: null };
const FAKE_KEY = 'sk-ant-loopback-fake';
const SEARCH_RESULTS = [{ title: 'Acme Inc', url: 'https://acme.example/' }, { title: 'Acme news', url: 'https://news.example/acme' }];

// A Messages API that searches once, then gives the structured output. It answers in a stream, as the binary asks.
function fakeMessagesApi() {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', (chunk) => { raw += chunk; }); req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* an empty body */ }
      requests.push({ path: req.url, key: req.headers['x-api-key'] ?? null });
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      if (req.url.startsWith('/v1/messages/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":100}'); return; }
      const tools = (body.tools ?? []).map((tool) => tool.name ?? tool.type);
      const last = body.messages?.findLast((message) => message.role === 'user');
      const results = (Array.isArray(last?.content) ? last.content : []).filter((block) => block.type === 'tool_result');
      let blocks, stop = 'tool_use', usage = {};
      if (tools.some((tool) => /web_search/u.test(String(tool)))) {
        blocks = [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'Acme official website' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: SEARCH_RESULTS.map(({ title, url }) => ({ type: 'web_search_result', title, url, encrypted_content: 'x', page_age: null })) },
          { type: 'text', text: 'Acme official website: https://acme.example/' }];
        stop = 'end_turn'; usage = { server_tool_use: { web_search_requests: 1 } };
      }
      else if (results.length && JSON.stringify(results).includes('Structured')) { blocks = [{ type: 'text', text: 'Done.' }]; stop = 'end_turn'; }
      else if (results.length || !tools.includes('WebSearch')) blocks = [{ type: 'tool_use', id: `toolu_so_${requests.length}`, name: 'StructuredOutput', input: DISCOVERED }];
      else blocks = [{ type: 'tool_use', id: `toolu_ws_${requests.length}`, name: 'WebSearch', input: { query: 'Acme official website' } }];
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': `req_${requests.length}` });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      send('message_start', { message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
      blocks.forEach((block, index) => {
        if (block.type === 'web_search_tool_result') send('content_block_start', { index, content_block: block });
        else {
          const call = block.type === 'tool_use' || block.type === 'server_tool_use';
          send('content_block_start', { index, content_block: call ? { ...block, input: {} } : { type: 'text', text: '' } });
          send('content_block_delta', { index, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
        }
        send('content_block_stop', { index });
      });
      send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20, ...usage } });
      send('message_stop', {});
      res.end();
    });
  });
  return { server, requests };
}

test('a real Claude Code binary runs a discovery with its search results through the adapter on a loopback API, and refuses to start without the key', { skip: !executable && 'JUSTUP_CLAUDE_CODE_PATH is not set' }, async (t) => {
  const { server, requests } = fakeMessagesApi();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const temp = mkdtempSync(join(tmpdir(), 'justup-claude-loopback-'));
  t.after(() => { server.close(); rmSync(temp, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const adapter = (withoutKey) => createClaudeCodeAdapter({ executable, apiKey: FAKE_KEY, tempRoot: temp, spawnImpl: (file, args, options) => {
    const env = { ...options.env, ANTHROPIC_BASE_URL: base };
    if (withoutKey) delete env.ANTHROPIC_API_KEY;
    return spawn(file, args, { ...options, env });
  } });
  const run = (withoutKey) => adapter(withoutKey).execute({ workload: 'company_resolution', stage: 'web_discovery', model: 'claude-haiku-5-5', system: 'Find the company.',
    input: JSON.stringify({ input: 'Acme' }), schema, maxWebSearchCalls: 1, maxOutputTokens: 1024, budgetNanodollars: 200_000_000, timeoutMs: 60_000 });
  const out = await run(false);
  assert.deepEqual(out.data, DISCOVERED);
  assert.deepEqual(out.searches, [{ query: 'Acme official website', results: SEARCH_RESULTS }], 'the search results reach the adapter');
  assert.ok(requests.length > 0 && requests.every((request) => request.key === FAKE_KEY), 'every request carries the given key and nothing else');
  // Without the key the binary finds no login of its own, since its configuration is fresh: the adapter refuses.
  const before = requests.length;
  await assert.rejects(run(true), (error) => error.code === 'dependency_unavailable');
  assert.equal(requests.slice(before).filter((request) => request.path.startsWith('/v1/messages') && !request.path.includes('count_tokens')).length, 0, 'no model call without the key');
});
