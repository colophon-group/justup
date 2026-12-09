// Development and CI stand-in for the Claude Messages API. It answers the real
// request shape behind the ordinary client and spend ledger, with no network:
// the adapter, its ledger reservations and its output checks all run as live.
import { createModelClient, MODELS, readModelLimits, WORKLOADS } from './anthropic.mjs';
import { createSpendLedger } from './spend-ledger.mjs';

// Fake answers are recorded under their own model, never a live one.
export const FAKE_MODEL = 'fake-model';
const FAKE_CATALOGUE = Object.freeze({ ...MODELS, [FAKE_MODEL]: MODELS[WORKLOADS.search_intent.model] });
const FAKE_MODELS = Object.freeze(Object.fromEntries(Object.keys(WORKLOADS).map((workload) => [workload, FAKE_MODEL])));
const FILTERS = ['companyInclude', 'companyExclude', 'titleAny', 'locations', 'workplaces', 'employmentTypes', 'postingLanguages', 'seniority'];

// A search for engineering titles, whatever the query says.
export function fakeInterpretation() {
  return { title: 'Engineering', configuration: { schemaVersion: 1, filters: { ...Object.fromEntries(FILTERS.map((key) => [key, null])), titleAny: ['engineer'] }, residualAi: null },
    requirements: [{ id: 'role', text: 'Engineer', handling: 'primary', reason: 'Synthetic title evidence.', bindings: [{ field: 'titleAny', values: ['engineer'] }], companyReference: null }] };
}

// An answer that asks for tools instead of answering: [{name, input}].
const TOOL_USE = Symbol('toolUse');
export const toolUse = (calls) => ({ [TOOL_USE]: calls });

// The Wire selection: read the facts, then pick up to six with the most current activity.
export function fakeWireSelection({ snapshot }, results) {
  const facts = results.find((result) => result.name === 'read_facts')?.result;
  if (!facts) return toolUse([{ name: 'read_facts', input: {} }]);
  return { snapshotId: snapshot.id, items: [...facts].sort((a, b) => b.current - a.current || a.id.localeCompare(b.id)).slice(0, 6)
    .map((fact) => ({ factId: fact.id, angle: 'counts' })) };
}

// Thrown by an answer to make the fake reply with a provider error.
export function providerError(status, type = 'api_error', message = 'Synthetic provider error.') {
  return Object.assign(new Error(message), { providerStatus: status, providerType: type });
}

const DEFAULT_ANSWERS = Object.freeze({ search_intent: fakeInterpretation, hiring_wire: fakeWireSelection });
// The schema tells the workloads apart: the request carries no workload name.
const workloadOf = (schema) => (schema?.required ?? []).includes('snapshotId') ? 'hiring_wire' : 'search_intent';

// The tool results so far, in order: [{name, input, result}].
function toolResults(messages) {
  const uses = new Map(messages.flatMap((message) => message.role === 'assistant' ? message.content.filter((block) => block.type === 'tool_use') : [])
    .map((block) => [block.id, block]));
  return messages.flatMap((message) => message.role === 'user' ? message.content.filter((block) => block.type === 'tool_result') : [])
    .map((block) => ({ name: uses.get(block.tool_use_id)?.name, input: uses.get(block.tool_use_id)?.input, result: JSON.parse(block.content) }));
}

// answers: {search_intent?(input, results, {signal}), hiring_wire?(...)} returning
// the output data or toolUse([...]), or throwing providerError(...). Usage is a
// quarter of the bytes.
export function fakeMessagesFetch({ answers = {}, onRequest = () => {} } = {}) {
  return async (_url, { body, signal } = {}) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const request = JSON.parse(body);
    onRequest(request);
    const workload = workloadOf(request.output_config?.format?.schema);
    const input = JSON.parse(request.messages[0].content[0].text);
    let data;
    try { data = await (answers[workload] ?? DEFAULT_ANSWERS[workload])(input, toolResults(request.messages), { signal }); }
    catch (error) {
      if (!error?.providerStatus) throw error;
      return Response.json({ type: 'error', error: { type: error.providerType, message: error.message } }, { status: error.providerStatus });
    }
    const turn = request.messages.length;
    const content = data?.[TOOL_USE] ? data[TOOL_USE].map((call, i) => ({ type: 'tool_use', id: `toolu_fake_${turn}_${i}`, name: call.name, input: call.input }))
      : [{ type: 'text', text: JSON.stringify(data) }];
    const text = JSON.stringify(content);
    return Response.json({ id: 'msg_fake', type: 'message', role: 'assistant', model: request.model,
      content, stop_reason: data?.[TOOL_USE] ? 'tool_use' : 'end_turn',
      usage: { input_tokens: Math.ceil(Buffer.byteLength(body) / 4), output_tokens: Math.ceil(Buffer.byteLength(text) / 4) } });
  };
}

// ledger: the spend ledger, or a db to keep one with the default limits.
export function createFakeModelClient({ ledger, db, answers, onRequest, now } = {}) {
  ledger ??= createSpendLedger({ db, limits: { anthropic: readModelLimits({}) } });
  return createModelClient({ ledger, apiKey: 'fake-model-development-key', fetch: fakeMessagesFetch({ answers, onRequest }), now,
    sleep: async () => {}, models: FAKE_MODELS, catalogue: FAKE_CATALOGUE });
}
