// Poll one server-owned task while it is pending: quickly for the first minute of waiting,
// then every ten seconds, never while the page is hidden, until its patience is used up.
// Waits are cancellable. Also waits out request limits.
import { ApiError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import type { SearchScope, Task, TaskResult } from "./types.ts";
export class TaskFailure extends ApiError {
  readonly retryable: boolean;
  /** When the task failed, which can be days before it is read. */
  readonly failedAt: number;
  constructor(code: string, message: string, retryable: boolean, failedAt: number) {
    super(503, code, message);
    this.name = "TaskFailure";
    this.retryable = retryable;
    this.failedAt = failedAt;
  }
}
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Task cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
// Resolves once the page is visible; outside a browser there is no page to hide.
function visible(signal: AbortSignal): Promise<void> {
  if (typeof document === "undefined" || !document.hidden) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", done);
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      document.removeEventListener("visibilitychange", done);
      reject(new DOMException("Task cancelled", "AbortError"));
    };
    document.addEventListener("visibilitychange", done);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
const FAST_POLLING_MS = 60_000, SLOW_POLL_MS = 10_000;
/** Asks again as soon as a request limit allows it. A wait of more than two minutes is passed on as the error it is. */
export async function whenAllowed<T>(ask: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (;;) try { return await ask(); } catch (error) {
    if (!(error instanceof ApiError && error.code === "rate_limit" && error.retryAfter && error.retryAfter <= 120)) throw error;
    await wait(error.retryAfter * 1000, signal);
  }
}
/** How long a pending task is read, and how many failed reads in a row are repeated. */
interface Patience { waitMs: number; repeats: number }
const ONE_MINUTE: Patience = { waitMs: 64_000, repeats: 0 };
// The runner checks one search at a time and tries each up to three times, for 90 seconds.
export const SEARCH_CHECK: Patience = { waitMs: 600_000, repeats: 6 };
const passes = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || error.status === 429 || error.status >= 500);
/** Whether polling ended because the task is over: it failed, or its record is gone (finished records are deleted after 30 days). */
export function taskOver(error: unknown): boolean {
  return error instanceof TaskFailure || error instanceof ApiError && error.status === 404;
}
export async function pollTask(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
  scope: SearchScope = "account",
  patience: Patience = ONE_MINUTE,
): Promise<TaskResult> {
  // Only time spent waiting while the page is visible uses up the patience.
  let waited = 0, failures = 0;
  const pause = async (ms: number) => { waited += ms; await wait(ms, signal); };
  for (let attempt = 1; waited < patience.waitMs; attempt++) {
    await visible(signal);
    if (signal.aborted) throw new DOMException("Task cancelled", "AbortError");
    let task: Task;
    try {
      task = await client.getTask(id, signal, scope);
      failures = 0;
    } catch (error) {
      if (!passes(error) || failures >= patience.repeats) throw error;
      await pause(Math.min(30_000, 1000 * 2 ** failures++));
      continue;
    }
    if (task.id !== id)
      throw new ApiError(
        409,
        "unexpected_task",
        "The service returned a different task. Please retry.",
      );
    if (
      (task.status === "succeeded" || task.status === "warning") &&
      task.result
    )
      return task.result;
    if (task.status === "failed")
      throw new TaskFailure(
        task.error?.code ?? "task_failed",
        task.error?.message ?? "The background check failed. Please try again.",
        task.error?.retryable ?? false,
        Date.parse(task.updatedAt),
      );
    // A finished task without a usable result ends the wait instead of polling on.
    if (task.status !== "pending" && task.status !== "running")
      throw new TaskFailure("task_failed", "The background check failed. Please try again.", true, Date.parse(task.updatedAt));
    await pause(waited < FAST_POLLING_MS ? Math.min(5000, 700 * attempt) : SLOW_POLL_MS);
  }
  throw new ApiError(
    408,
    "task_pending",
    "This check is taking longer than usual. Check again to see whether it has finished.",
  );
}
