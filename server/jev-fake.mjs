// Development and CI stand-in for the JEV provider. It answers the real
// request shape behind the ordinary client and spend ledger, with no network.
import { createJevClient, JEV_MODEL, PROMPT_VERSION } from './jev.mjs';

// Fake verdicts are keyed apart from live ones and can never be served to a live scan.
export const FAKE_CLASSIFIER_VERSION = `fake-jev/${PROMPT_VERSION}`;

const answer = (choice) => ({ type: 'choice', choice, confidence: 0.99, probabilities: {
  accepted: choice === 'accepted' ? 0.98 : 0.01, rejected: choice === 'rejected' ? 0.98 : 0.01,
  insufficient_evidence: choice === 'insufficient_evidence' ? 0.98 : 0.01 } });

// Accepts a posting whose description contains every word of four or more
// letters in the condition; rejects it otherwise.
export function keywordDecision(job, condition) {
  const text = job.descriptionText.toLocaleLowerCase('en');
  const words = condition.toLocaleLowerCase('en').match(/\p{L}{4,}/gu) ?? [];
  return words.every((word) => text.includes(word)) ? 'accepted' : 'rejected';
}

// decide(job, condition) -> 'accepted' | 'rejected' | 'insufficient_evidence', where
// job is the provider-visible {title, companyName, descriptionText}. Usage is a
// quarter of the request bytes, always below the client's reservation.
export function fakeJevFetch({ decide = keywordDecision, onRequest = () => {} } = {}) {
  return async (_url, { body, signal } = {}) => {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const request = JSON.parse(body);
    onRequest(request);
    const answers = Object.fromEntries(Object.entries(request.questions)
      .map(([key, q]) => [key, answer(decide(q.instructions.job, request.state.query))]));
    return Response.json({ model: JEV_MODEL, answers,
      usage: { input_tokens: Math.ceil(Buffer.byteLength(body) / 4), output_tokens: Object.keys(answers).length * 8 } });
  };
}

export function createFakeJevClient({ ledger, decide, onRequest, now } = {}) {
  return createJevClient({ ledger, apiKey: 'fake-jev-development-key', fetch: fakeJevFetch({ decide, onRequest }), now,
    sleep: async () => {}, classifierVersion: FAKE_CLASSIFIER_VERSION });
}

// Stands in for server/descriptions.mjs: every posting has `text`, or what `text(job)` returns.
export const fakeDescriptions = (text) => ({ read: async (job) => ({ text: typeof text === 'function' ? text(job) : text }) });
