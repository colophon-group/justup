// Poll one server-owned task with a bounded schedule and cancellable waits, and wait out request limits.
import { ApiError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import type { SearchScope, Task, TaskResult } from "./types.ts";
export class TaskFailure extends ApiError {
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(503, code, message);
    this.name = "TaskFailure";
    this.retryable = retryable;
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
export async function pollTask(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
  scope: SearchScope = "account",
  patience: Patience = ONE_MINUTE,
): Promise<TaskResult> {
  let waited = 0, failures = 0;
  const pause = async (ms: number) => { waited += ms; await wait(ms, signal); };
  for (let attempt = 1; waited < patience.waitMs; attempt++) {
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
      );
    await pause(Math.min(5000, 700 * attempt));
  }
  throw new ApiError(
    408,
    "task_pending",
    "This check is taking longer than usual. Check again to see whether it has finished.",
  );
}
