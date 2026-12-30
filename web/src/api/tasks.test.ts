// How long a background check is read, and which failed reads are repeated.
import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import { decodeTask } from "./decode.ts";
import { pollTask, SEARCH_CHECK, TaskFailure, whenAllowed } from "./tasks.ts";
import type { Task } from "./types.ts";
const pending: Task = { id: "check", kind: "search_intent", status: "pending", updatedAt: "2026-12-06T08:00:00.000Z", result: null, error: null };
const search = { id: "s", revision: 1, query: "Library jobs", title: "Library", status: "ready", requirements: [], warnings: [] };
const done = { ...pending, status: "succeeded", result: { search } } as unknown as Task;
const down = () => { throw new ApiError(503, "unavailable", "The service could not complete this request."); };
type Clock = { mock: { timers: { enable(options: { apis: ["setTimeout"] }): void; tick(ms: number): void } } };
/** Reads the check with a clock that jumps from one read to the next. */
async function read(t: Clock, answer: (read: number, seconds: number) => Task, patience?: typeof SEARCH_CHECK) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, seconds = 0, settled = false;
  const client = { getTask: async () => answer(++reads, seconds) } as unknown as ApiClient;
  const outcome = pollTask(client, "check", new AbortController().signal, "account", patience)
    .then(result => ({ result, error: null }), (error: unknown) => ({ result: null, error })).finally(() => { settled = true; });
  while (!settled) {
    await new Promise(resolve => setImmediate(resolve));
    if (!settled) { t.mock.timers.tick(100); seconds += 0.1; }
  }
  return { ...await outcome, reads, seconds };
}
test("a search check that waits behind others is read until it ends", async t => {
  const { result } = await read(t, (_, seconds) => seconds > 300 ? done : pending, SEARCH_CHECK);
  assert.deepEqual(result, { search });
});
test("a search check that never ends stops being read after ten minutes", async t => {
  const { error, seconds } = await read(t, () => pending, SEARCH_CHECK);
  assert.ok(error instanceof ApiError && error.code === "task_pending");
  assert.ok(seconds >= 600 && seconds < 610, String(seconds));
});
test("a short outage does not end a search check, a long one does", async t => {
  assert.deepEqual((await read(t, count => count < 5 ? down() : done, SEARCH_CHECK)).result, { search });
  t.mock.timers.reset();
  const { error, reads } = await read(t, down, SEARCH_CHECK);
  assert.ok(error instanceof ApiError && error.status === 503); assert.equal(reads, 7);
});
test("a refused read is not repeated", async t => {
  const { error, reads } = await read(t, () => { throw new ApiError(404, "not_found", "Task not found."); }, SEARCH_CHECK);
  assert.ok(error instanceof ApiError && error.status === 404); assert.equal(reads, 1);
});
test("a company check keeps its minute and reports a failed read at once", async t => {
  const waited = await read(t, () => pending);
  assert.ok(waited.error instanceof ApiError && waited.error.code === "task_pending"); assert.equal(waited.reads, 16);
  t.mock.timers.reset();
  assert.equal((await read(t, down)).reads, 1);
});
test("a check that another change ended reads as an interrupted one", async t => {
  for (const status of ["cancelled", "succeeded", "warning"]) {
    const ended = decodeTask({ id: "check", kind: "search_intent", status, updatedAt: "2026-12-06T08:00:00.000Z", result: null, error: null });
    const { error } = await read(t, () => ended, SEARCH_CHECK);
    assert.ok(error instanceof TaskFailure && error.retryable && error.code === "task_superseded" && /was interrupted/u.test(error.message));
    t.mock.timers.reset();
  }
});
test("a failed check says when it failed, not when it is read", async t => {
  const failed = decodeTask({ ...pending, status: "failed", error: { code: "free_searches_used", message: "Used up.", retryable: false } });
  const { error } = await read(t, () => failed, SEARCH_CHECK);
  assert.ok(error instanceof TaskFailure && error.failedAt === Date.parse("2026-12-06T08:00:00.000Z"));
});
test("a request over a limit is repeated after exactly the wait, until it is allowed or cancelled", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise(resolve => setImmediate(resolve)), limited = (seconds?: number) => new ApiError(429, "rate_limit", "Too many requests.", undefined, seconds);
  let asked = 0;
  const page = whenAllowed(async () => { if (++asked < 3) throw limited(20); return "page"; }, new AbortController().signal);
  await turn(); t.mock.timers.tick(19_999); await turn(); assert.equal(asked, 1);
  t.mock.timers.tick(1); await turn(); assert.equal(asked, 2);
  t.mock.timers.tick(20_000); assert.equal(await page, "page");
  const left = new AbortController(), cancelled = whenAllowed(async () => { throw limited(20); }, left.signal);
  await turn(); left.abort(); await assert.rejects(cancelled, { name: "AbortError" });
  for (const error of [limited(), limited(3600), new ApiError(503, "unavailable", "Unavailable.", undefined, 5)])
    await assert.rejects(whenAllowed(async () => { throw error; }, new AbortController().signal), error);
});
