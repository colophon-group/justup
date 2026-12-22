import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ApiError, errorText, isAbortError } from "../../api/client.ts";
import type { ApiClient } from "../../api/client.ts";
import { pollTask, TaskFailure } from "../../api/tasks.ts";
import type { Search, SearchOptions, SearchScope, SearchSubmission, Session, TaskResult } from "../../api/types.ts";
import {
  emptyWorkspace,
  queryText,
  selectedSearch,
  workspaceReducer,
} from "./workspace.ts";
import type { Action } from "./workspace.ts";
import { useWorkspacePersistence } from "./useWorkspacePersistence.ts";
interface Mutation {
  key: string;
  submission?: SearchSubmission;
  attempted?: boolean;
  submittedText?: string;
}
interface Operation { controller: AbortController; token: symbol }
export function useWorkspace(
  client: ApiClient,
  session: Session | null,
  onVisitorRebootstrap: () => Promise<void>,
) {
  const [state, dispatch] = useReducer(
    workspaceReducer,
    undefined,
    emptyWorkspace,
  );
  const current = useRef(state);
  current.current = state;
  const serial = useRef(0);
  const [newOptions, setNewOptions] = useState<SearchOptions>({ followedOnly: false, postingLanguages: [] });
  const [optionsSaving, setOptionsSaving] = useState(false);
  const optionsOperation = useRef<AbortController | null>(null);
  const [accountSuggested, setAccountSuggested] = useState(false);
  const [resumption, setResumption] = useState(0);
  // A search sent before the session is known runs once it is. Editing the text or opening another search takes it back.
  const [waiting, setWaiting] = useState(false);
  const apply = useCallback((action: Action) => {
    if (["editing", "query", "select", "new", "discardNew", "accepted", "submitted", "deleted"].includes(action.type)) serial.current++;
    current.current = workspaceReducer(current.current, action);
    dispatch(action);
  }, []);
  const operation = useRef<Operation | null>(null);
  const resumedTasks = useRef(new Set<string>());
  const mutations = useRef(new Map<string, Mutation>()),
    confirmationKeys = useRef(new Map<string, string>());
  const cancel = useCallback(() => {
    operation.current?.controller.abort();
    operation.current = null;
  }, []);
  const userId = session?.user?.id;
  const scope: SearchScope | null = session?.user ? "account" : session?.capabilities.visitorSearch ? "visitor" : null;
  const persistence = useWorkspacePersistence({ client, scope, owner: userId, hasVisitor: !!session?.visitor, onVisitorRebootstrap, state, current, serial, apply });
  useEffect(() => {
    const stop = client.onSessionSuspended(() => {
      // Cancel the poll's wait as well as any current GET. Its recorded task
      // remains on the search; no new interpretation is submitted on resume.
      cancel();
      apply({ type: 'busy', value: false });
    });
    const restart = client.onSessionResumed(() => {
      const task = selectedSearch(current.current)?.draft?.taskId;
      if (task) resumedTasks.current.delete(task);
      setResumption(value => value + 1);
    });
    return () => { stop(); restart(); };
  }, [client, cancel, apply]);
  useEffect(() => {
    optionsOperation.current?.abort();
    optionsOperation.current = null;
    setOptionsSaving(false);
    setNewOptions({ followedOnly: false, postingLanguages: [] });
    mutations.current.clear();
    confirmationKeys.current.clear();
    resumedTasks.current.clear();
    setAccountSuggested(false);
    return cancel;
  }, [userId, scope, cancel]);
  useEffect(() => () => { cancel(); optionsOperation.current?.abort(); }, [cancel]);
  // Opening the tab that is already selected keeps its running request.
  const select = (id: string) => {
    if (current.current.selectedId === id) return;
    setWaiting(false);
    cancel();
    apply({ type: "select", id });
  };
  const newSearch = () => {
    if (current.current.selectedId === null && current.current.drafts.new !== undefined) return;
    setWaiting(false);
    cancel();
    apply({ type: "new" });
  };
  const discardNew = () => {
    setWaiting(false);
    if (current.current.selectedId === null) cancel();
    setNewOptions({ followedOnly: false, postingLanguages: [] });
    apply({ type: "discardNew" });
  };
  const applyResult = useCallback((active: Operation, result: TaskResult, targetId: string, expectedRevision: number, submitted: string, previousId: string | null) => {
    if (active !== operation.current) return;
    const query = submitted.trim();
    if ("proposal" in result) {
      if (result.proposal.searchId !== targetId || result.proposal.expectedRevision !== expectedRevision)
        throw new ApiError(409, "unexpected_proposal", "The service returned an outdated proposal. Please retry.");
      if (queryText(current.current).trim() === query) apply({ type: "proposal", proposal: result.proposal });
      else apply({ type: "status", text: "The earlier search needs clarification. Submit your updated text to continue.", busy: false });
    } else if ("search" in result) {
      if (result.search.id !== targetId || result.search.status !== "ready" || result.search.query !== query || result.search.revision <= expectedRevision)
        throw new ApiError(409, "unexpected_revision", "The service returned an unexpected search revision. Please reconnect.");
      apply({ type: "accepted", search: result.search, submitted, previousId });
    } else throw new Error("The search task returned an unrelated result.");
  }, [apply]);
  const resume = useCallback(async (search: Search) => {
    const draft = search.draft;
    if (!scope || !draft?.taskId) return;
    cancel();
    const active = { controller: new AbortController(), token: Symbol("resumed search") };
    operation.current = active; resumedTasks.current.add(draft.taskId);
    const displayed = queryText(current.current);
    const submitted = displayed.trim() === draft.query ? displayed : draft.query;
    apply({ type: "status", text: "Checking the existing search…", busy: true });
    try {
      const result = await pollTask(client, draft.taskId, active.controller.signal, scope);
      applyResult(active, result, search.id, search.revision, submitted, search.id);
    } catch (error) {
      if (active === operation.current && !isAbortError(error)) {
        if (error instanceof TaskFailure) apply({ type: "taskFailed", id: search.id });
        apply({ type: "status", text: errorText(error), busy: false });
      }
    } finally {
      if (active === operation.current) { operation.current = null; apply({ type: "busy", value: false }); }
    }
  }, [client, scope, cancel, apply, applyResult]);
  const submit = async () => {
    if (optionsOperation.current) return;
    if (!session) { setWaiting(!!queryText(current.current).trim()); return; }
    if (!scope || !session.capabilities.search) {
      apply({
        type: "status",
        text: "Search interpretation is unavailable right now. Your accepted searches remain available.",
      });
      return;
    }
    const snapshot = current.current,
      search = selectedSearch(snapshot),
      submittedText = queryText(snapshot),
      query = submittedText.trim();
    if (!query) return;
    if (search?.draft?.taskId && search.draft.query === query && !["interrupted", "failed"].includes(search.draft.status ?? "")) {
      await resume(search); return;
    }
    cancel();
    const active = {
      controller: new AbortController(),
      token: Symbol("submission"),
    };
    operation.current = active;
    const fingerprint = JSON.stringify([
      search?.id ?? null,
      search?.revision ?? null,
      query,
      search ? null : newOptions,
    ]);
    const mutation = mutations.current.get(fingerprint) ?? {
      key: crypto.randomUUID(),
    };
    mutations.current.set(fingerprint, mutation);
    apply({
      type: "status",
      text: "Checking every requirement…",
      busy: true,
    });
    try {
      if (search || !mutation.attempted) await persistence.flush(active.controller.signal);
      if (active !== operation.current) return;
      mutation.submittedText ??= submittedText;
      mutation.attempted = true;
      mutation.submission ??= search
        ? await client.editSearch(
            search.id,
            {
              query,
              expectedRevision: search.revision,
              requestKey: mutation.key,
            },
            active.controller.signal,
            scope,
          )
        : await client.createSearch(
            { query, requestKey: mutation.key, ...(newOptions.followedOnly || newOptions.postingLanguages.length ? { options: newOptions } : {}) },
            active.controller.signal,
            scope,
          );
      if (active !== operation.current) return;
      if (search && mutation.submission.search.id !== search.id)
        throw new ApiError(409, "unexpected_search", "The service returned a different search. Please reconnect.");
      if (mutation.submission.task) {
        resumedTasks.current.add(mutation.submission.task.id);
        apply({ type: "submitted", search: { ...mutation.submission.search, draft: { query, taskId: mutation.submission.task.id } }, previousId: snapshot.selectedId });
      } else if (!search && mutation.submission.search.status !== "ready") {
        apply({ type: "submitted", search: mutation.submission.search, previousId: snapshot.selectedId });
        mutations.current.set(JSON.stringify([mutation.submission.search.id, mutation.submission.search.revision, query, null]), mutation);
      }
      if (!search) {
        setNewOptions({ followedOnly: false, postingLanguages: [] });
        if (!mutation.submission.task && mutation.submission.search.status === "ready") apply({ type: "submitted", search: mutation.submission.search, previousId: snapshot.selectedId });
        await persistence.refreshAfterCreate({ id: mutation.submission.search.id, submitted: mutation.submittedText ?? submittedText });
        if (active !== operation.current) return;
      }
      const result = mutation.submission.task
        ? await pollTask(
            client,
            mutation.submission.task.id,
            active.controller.signal,
            scope,
          )
        : { search: mutation.submission.search };
      if (active !== operation.current) return;
      applyResult(active, result, mutation.submission.search.id, search?.revision ?? 0, submittedText,
        search?.id ?? mutation.submission.search.id);
      if ("search" in result)
        for (const [key, value] of mutations.current) if (value === mutation) mutations.current.delete(key);
    } catch (error) {
      if (active !== operation.current || isAbortError(error)) return;
      if (!search && mutation.attempted && !mutation.submission && error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === "invalid_response")) {
        await persistence.refreshAfterCreate(undefined, mutation.submittedText);
        if (active !== operation.current) return;
      }
      if (error instanceof TaskFailure) {
        for (const [key, value] of mutations.current) if (value === mutation) mutations.current.delete(key);
        if (mutation.submission) apply({ type: "taskFailed", id: mutation.submission.search.id });
      }
      if (scope === "visitor" && error instanceof ApiError && error.code === "task_limit") setAccountSuggested(true);
      apply({
        type: "status",
        text: `${errorText(error)}${search ? " The last accepted revision and its results are unchanged." : ""}`,
        busy: false,
      });
    } finally {
      if (active === operation.current) {
        operation.current = null;
        apply({ type: "busy", value: false });
      }
    }
  };
  useEffect(() => {
    if (!waiting || !session) return;
    setWaiting(false);
    void submit();
  }, [waiting, session]);
  const saveOptions = async (change: Partial<SearchOptions>, expectedRevision?: number) => {
    if (optionsOperation.current || !scope) return false;
    const search = selectedSearch(current.current);
    if (!search) { setNewOptions(previous => ({ ...previous, ...change })); return true; }
    if (!search.options || search.revision !== expectedRevision) return false;
    const options = { ...search.options, ...change };
    const changed = options.followedOnly !== search.options.followedOnly || JSON.stringify([...search.options.postingLanguages].sort()) !== JSON.stringify([...options.postingLanguages].sort());
    // Closing an unchanged selection is not a mutation: existing task polling
    // and clarification remain valid at the same accepted revision.
    if (!changed) return true;
    cancel();
    const controller = new AbortController();
    optionsOperation.current = controller; setOptionsSaving(true);
    apply({ type: "busy", value: false });
    try {
      const updated = await client.updateSearchOptions(search.id, { ...options, expectedRevision: search.revision }, controller.signal, scope);
      if (optionsOperation.current !== controller) return false;
      if (updated.id !== search.id || updated.revision !== search.revision + (changed ? 1 : 0) || !updated.options
        || updated.query !== search.query || updated.options.followedOnly !== options.followedOnly
        || JSON.stringify([...updated.options.postingLanguages].sort()) !== JSON.stringify([...options.postingLanguages].sort()))
        throw new ApiError(409, "unexpected_options", "Search option changes could not be confirmed. Review the saved choices before trying again.");
      apply({ type: "optionsSaved", search: updated });
      return true;
    } catch (error) {
      if (optionsOperation.current !== controller) return false;
      // A lost reply may have committed. Read canonical state; never retry a
      // mutation automatically or replace the editor with submitted text.
      if (!controller.signal.aborted) {
        try {
          const searches = await client.listSearches(controller.signal, scope);
          const remote = searches.find(item => item.id === search.id);
          if (optionsOperation.current !== controller) return false;
          if (remote) {
            apply({ type: "optionsSaved", search: remote });
            // A rejected write may leave the exact recorded interpretation
            // alive. Resume only that canonically confirmed GET task; a new
            // revision or interrupted draft never revives invalidated work.
            if (remote.revision === search.revision && remote.query === search.query
              && search.draft?.taskId && remote.draft?.taskId === search.draft.taskId
              && remote.draft.query === search.draft.query && !remote.proposal
              && !["interrupted", "failed"].includes(remote.draft.status ?? ""))
              resumedTasks.current.delete(search.draft.taskId);
          }
        } catch { /* The explicit error keeps the uncertainty visible. */ }
      }
      if (optionsOperation.current === controller) apply({ type: "status", text: "Search option changes could not be confirmed. Review the saved choices before trying again.", busy: false });
      return false;
    } finally {
      if (optionsOperation.current === controller) { optionsOperation.current = null; setOptionsSaving(false); }
    }
  };
  const refreshFollowedSearches = useCallback(async (ids: string[] | null, signal: AbortSignal) => {
    if (scope !== 'account') return;
    const searches = await client.listSearches(signal, scope);
    if (signal.aborted) return;
    for (const remote of searches) {
      const local = current.current.searches.find(search => search.id === remote.id);
      if (local && remote.revision > local.revision && (ids === null ? local.options?.followedOnly : ids.includes(remote.id))) {
        if (current.current.selectedId === remote.id) cancel();
        apply({ type: 'optionsSaved', search: remote });
      }
    }
  }, [client, scope, cancel, apply]);
  const confirm = async () => {
    const proposal = current.current.proposal;
    if (!proposal || !scope) return;
    cancel();
    const active = {
      controller: new AbortController(),
      token: Symbol("confirmation"),
    };
    operation.current = active;
    const confirmationId = `${proposal.proposalId}:${proposal.expectedRevision}`;
    const confirmationKey =
      confirmationKeys.current.get(confirmationId) ?? crypto.randomUUID();
    confirmationKeys.current.set(confirmationId, confirmationKey);
    apply({ type: "status", text: "", busy: true });
    try {
      await persistence.flush(active.controller.signal);
      if (active !== operation.current) return;
      const accepted = await client.confirmSearch(
        proposal.searchId,
        {
          proposalId: proposal.proposalId,
          expectedRevision: proposal.expectedRevision,
        },
        confirmationKey,
        active.controller.signal,
        scope,
      );
      if (active !== operation.current) return;
      if (
        accepted.id !== proposal.searchId ||
        accepted.revision <= proposal.expectedRevision ||
        accepted.status !== "ready"
      )
        throw new Error(
          "The service returned an unexpected confirmed revision.",
        );
      confirmationKeys.current.delete(confirmationId);
      apply({
        type: "accepted",
        search: accepted,
        submitted: proposal.query,
        previousId: current.current.selectedId,
        confirmed: true,
      });
    } catch (error) {
      if (active === operation.current && !isAbortError(error))
        apply({
          type: "status",
          text: `${errorText(error)} The last accepted search is unchanged.`,
          busy: false,
        });
    } finally {
      if (active === operation.current) operation.current = null;
    }
  };
  const remove = async (id: string) => {
    await persistence.deleteOwnedSearch(id, () => {
      if (current.current.selectedId === id) cancel();
      apply({ type: "deleted", id });
    });
  };
  const flushForAuthentication = useCallback(async (signal?: AbortSignal) => {
    if (!scope && queryText(current.current).trim())
      throw new Error("Search storage is unavailable. Reconnect before signing in to keep this draft.");
    await persistence.flush(signal);
  }, [scope, persistence.flush]);
  const selected = selectedSearch(state);
  useEffect(() => {
    const taskId = selected?.draft?.taskId;
    if (!client.isSessionSuspended() && !optionsOperation.current && !persistence.loading && selected && taskId && !selected.proposal && !operation.current
      && !["interrupted", "failed"].includes(selected.draft?.status ?? "") && !resumedTasks.current.has(taskId)) void resume(selected);
  }, [client, selected?.id, selected?.revision, selected?.draft?.taskId, selected?.proposal, persistence.loading, resume, resumption, optionsSaving]);
  return {
    ...persistence,
    flush: flushForAuthentication,
    recover: async (draftId: string, action: "use" | "discard") => {
      cancel(); apply({ type: "busy", value: false });
      return persistence.recover(draftId, action);
    },
    resolveConflict: (choice: "local" | "saved") => {
      cancel(); apply({ type: "busy", value: false });
      persistence.resolveConflict(choice);
    },
    scope,
    waiting,
    accountSuggested,
    optionsSaving,
    postingLanguages: selectedSearch(state) ? selectedSearch(state)?.options?.postingLanguages ?? [] : newOptions.postingLanguages,
    followedOnly: selectedSearch(state)?.options?.followedOnly ?? newOptions.followedOnly,
    savePostingLanguages: (postingLanguages: string[], revision?: number) => saveOptions({ postingLanguages }, revision),
    saveFollowedOnly: (followedOnly: boolean, revision?: number) => saveOptions({ followedOnly }, revision),
    refreshFollowedSearches,
    state,
    search: selectedSearch(state),
    query: queryText(state),
    beginEditing: () => apply({ type: "editing" }),
    setQuery: (value: string) => { setWaiting(false); apply({ type: "query", value }); },
    submit,
    confirm,
    select,
    newSearch,
    discardNew,
    remove,
  };
}
