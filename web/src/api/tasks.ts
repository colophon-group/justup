// Poll one server-owned task while it is pending: quickly for the first minute,
// then every ten seconds, never while the page is hidden. Waits are cancellable.
import { ApiError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import type { SearchScope, TaskResult } from "./types.ts";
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
export async function pollTask(
  client: ApiClient,
  id: string,
  signal: AbortSignal,
  scope: SearchScope = "account",
): Promise<TaskResult> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    await visible(signal);
    if (signal.aborted) throw new DOMException("Task cancelled", "AbortError");
    const task = await client.getTask(id, signal, scope);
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
    // A finished task without a usable result ends the wait instead of polling forever.
    if (task.status !== "pending" && task.status !== "running")
      throw new TaskFailure("task_failed", "The background check failed. Please try again.", true);
    await wait(Date.now() - started < FAST_POLLING_MS ? Math.min(5000, 700 * (attempt + 1)) : SLOW_POLL_MS, signal);
  }
}
