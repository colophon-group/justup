// Development and CI stand-in for the Google Gemini API. It answers the real
// request shape behind the ordinary client and spend ledger, with no network:
// the adapter, its ledger reservations and its output checks all run as live.
import { createModelClient, GEMINI_PROVIDER, MODELS, readModelLimits, WORKLOADS } from './gemini.mjs';
import { WIRE_LOCALES } from '../shared/hiring-wire-phrase.mjs';
import { createSpendLedger } from './spend-ledger.mjs';
import { localInterpretation } from './local-providers.mjs';

// Fake answers are recorded under their own model, never a live one.
export const FAKE_MODEL = 'fake-model';
const FAKE_CATALOGUE = Object.freeze({ ...MODELS, [FAKE_MODEL]: MODELS[WORKLOADS.search_intent.model] });
const FAKE_MODELS = Object.freeze(Object.fromEntries(Object.keys(WORKLOADS).map((workload) => [workload, FAKE_MODEL])));

// One canned phrase per metric, in the order en, de, fr, it, es.
const WIRE_PHRASES = Object.freeze({
  increase: ['Listing activity picks up', 'Stellenaktivität nimmt zu', 'Les annonces accélèrent', 'L’attività degli annunci accelera', 'Aumentan las nuevas ofertas'],
  decrease: ['A quieter week at the source', 'Ruhigere Woche an der Quelle', 'Une semaine plus calme à la source', 'Una settimana più tranquilla alla fonte', 'Una semana más tranquila en origen'],
  steady: ['New listings hold steady', 'Neue Stellen bleiben stabil', 'Les nouvelles annonces restent stables', 'I nuovi annunci restano stabili', 'Las nuevas ofertas se mantienen'],
  new_activity: ['New listings after a quiet week', 'Neue Stellen nach ruhiger Woche', 'De nouvelles annonces après une semaine calme', 'Nuovi annunci dopo una settimana tranquilla', 'Nuevas ofertas tras una semana tranquila'],
  most_listings: ['The busiest board of the week', 'Die meisten neuen Stellen der Woche', 'Le plus d’annonces de la semaine', 'La bacheca più attiva della settimana', 'El tablón más activo de la semana'],
  one_day: ['New listings arrive all at once', 'Neue Stellen auf einen Schlag', 'Les annonces arrivent d’un coup', 'Annunci arrivati tutti insieme', 'Ofertas publicadas de golpe'],
  every_day: ['New listings every day', 'Jeden Tag neue Stellen', 'De nouvelles annonces chaque jour', 'Nuovi annunci ogni giorno', 'Nuevas ofertas cada día'],
});
export const fakeWireItem = ({ factId, metrics }, metric = metrics[0]) => ({ factId, metric,
  headlines: Object.fromEntries(WIRE_LOCALES.map((locale, index) => [locale, WIRE_PHRASES[metric][index]])) });
// The Wire selection: up to six candidates with the most current activity.
export function fakeWireSelection({ candidates }) {
  return { items: [...candidates].sort((a, b) => b.current - a.current || a.factId.localeCompare(b.factId)).slice(0, 6).map((candidate) => fakeWireItem(candidate)) };
}

// Thrown by an answer to make the fake reply with a provider error.
export function providerError(status, type = 'api_error', message = 'Synthetic provider error.') {
  return Object.assign(new Error(message), { providerStatus: status, providerType: type });
}

// Search answers with the local run's canned interpreter (server/local-providers.mjs).
const DEFAULT_ANSWERS = Object.freeze({ search_intent: localInterpretation, hiring_wire: fakeWireSelection });
// The schema tells the workloads apart: the request carries no workload name.
const workloadOf = (schema) => (schema?.required ?? []).includes('items') ? 'hiring_wire' : 'search_intent';

// answers: {search_intent?(input, {signal}), hiring_wire?(...)} returning the
// output data or throwing providerError(...). Usage is a quarter of the bytes.
export function fakeGeminiFetch({ answers = {}, onRequest = () => {} } = {}) {
  return async (url, { body, signal } = {}) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const request = JSON.parse(body);
    onRequest(request);
    const workload = workloadOf(request.generationConfig?.responseJsonSchema);
    const input = JSON.parse(request.contents[0].parts[0].text);
    const modelMatch = /\/([^/?]+):generateContent$/u.exec(String(url));
    const model = modelMatch ? decodeURIComponent(modelMatch[1]) : FAKE_MODEL;
    let data;
    try { data = await (answers[workload] ?? DEFAULT_ANSWERS[workload])(input, { signal }); }
    catch (error) {
      if (!error?.providerStatus) throw error;
      return Response.json({ error: { code: error.providerStatus, status: error.providerType, message: error.message } }, { status: error.providerStatus });
    }
    const text = JSON.stringify(data);
    return Response.json({
      modelVersion: model,
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
      usageMetadata: {
        promptTokenCount: Math.ceil(Buffer.byteLength(body) / 4),
        candidatesTokenCount: Math.ceil(Buffer.byteLength(text) / 4),
      },
    });
  };
}

// ledger: the spend ledger, or a db to keep one with the default limits.
export function createFakeModelClient({ ledger, db, answers, onRequest, now } = {}) {
  ledger ??= createSpendLedger({ db, limits: { [GEMINI_PROVIDER]: readModelLimits({}) }, openedAt: () => null });
  return createModelClient({ ledger, apiKey: 'fake-model-development-key', fetch: fakeGeminiFetch({ answers, onRequest }), now,
    sleep: async () => {}, models: FAKE_MODELS, catalogue: FAKE_CATALOGUE });
}
