// One owner-scoped CAS writer saves drafts without letting delayed replies replace current typing.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { ApiError, errorText, isAbortError } from "../../api/client.ts";
import type { ApiClient } from "../../api/client.ts";
import type { SavedWorkspaceState, Search, SearchScope, WorkspaceSnapshot } from "../../api/types.ts";
import { unsavedTexts as textsMissingIn, mergeWorkspaceEdits, savedWorkspace, reconcileInvalidatedSearch, unsavedEdits, withoutClashes } from "./workspace.ts";
import type { Action, Workspace } from "./workspace.ts";

interface Props {
  client: ApiClient;
  scope: SearchScope | null;
  owner: string | undefined;
  hasVisitor: boolean;
  onVisitorRebootstrap: () => Promise<void>;
  /** Text kept from searches that ended. It is not stored again before the reader changes it or signs in. */
  keptText: string | undefined;
  state: Workspace;
  current: MutableRefObject<Workspace>;
  serial: MutableRefObject<number>;
  apply: (action: Action) => void;
  /** The positions the reader has opened, kept by the app for every list that shows them. */
  viewed: ReadonlySet<string>;
  setViewed: Dispatch<SetStateAction<ReadonlySet<string>>>;
  /** Those of them the server has not confirmed. The app keeps them through a sign-in and clears them for another reader. */
  unsentViewed: Set<string>;
  /** The workspace opens with edits that are not stored. Every read keeps them until one has succeeded. */
  opensUnsaved: boolean;
}
/** `atSignIn`: the other copy is the account's own, from before this sign-in. */
interface Conflict { remote: WorkspaceSnapshot; searches: Search[]; base: SavedWorkspaceState; atSignIn: boolean }
/** A deletion that ended without the server's answer, with the search's text as it was then. */
interface UnansweredDeletion { id: string; text: string; onDeleted: () => void }
interface RecoveredCreate { local: SavedWorkspaceState; remote: SavedWorkspaceState }
function storedView(local: SavedWorkspaceState, recovered: RecoveredCreate | null): SavedWorkspaceState {
  if (!recovered) return local;
  const projected = mergeWorkspaceEdits(recovered.local, local, recovered.remote);
  if (local.activeSearchId === null && local.drafts.new !== recovered.local.drafts.new) projected.activeSearchId = null;
  return projected;
}
function deletedSearchDrafts(conflict: Conflict, local: Workspace) {
  const known = new Set(conflict.searches.map(search => search.id));
  const drafts = new Map(Object.entries(local.drafts).filter(([id]) => id !== "new" && !known.has(id)));
  if (local.selectedId && !known.has(local.selectedId) && !drafts.has(local.selectedId))
    drafts.set(local.selectedId, local.searches.find(search => search.id === local.selectedId)?.query ?? "");
  return [...drafts].map(([id, text]) => ({ id, text, title: local.searches.find(search => search.id === id)?.title || null }));
}
// Marks go out in groups of this size, one group per flush. More at once would use up the reader's own requests.
const VIEWED_PER_FLUSH = 5;
const fingerprint = (state: SavedWorkspaceState) => JSON.stringify({
  activeSearchId: state.activeSearchId,
  drafts: Object.fromEntries(Object.entries(state.drafts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
});
/** Whether the same draft was changed to different texts on both sides. */
const draftsClash = (base: SavedWorkspaceState, local: SavedWorkspaceState, remote: SavedWorkspaceState) =>
  [...new Set([base, local, remote].flatMap(state => Object.keys(state.drafts)))]
    .some(id => local.drafts[id] !== base.drafts[id] && remote.drafts[id] !== base.drafts[id] && local.drafts[id] !== remote.drafts[id]);
/** The search open on this page stays open. The stored one, which another device may have changed, counts only once this one is gone. */
const keepingOpen = (saved: SavedWorkspaceState, openId: string | null, searches: Search[]): SavedWorkspaceState =>
  openId === null || searches.some(search => search.id === openId) ? { ...saved, activeSearchId: openId } : saved;
const withoutSearch = (saved: SavedWorkspaceState, id: string): SavedWorkspaceState => ({
  activeSearchId: saved.activeSearchId === id ? null : saved.activeSearchId,
  drafts: Object.fromEntries(Object.entries(saved.drafts).filter(([key]) => key !== id)),
});
export function useWorkspacePersistence({ client, scope, owner, hasVisitor, onVisitorRebootstrap, keptText, state, current, serial, apply, viewed, setViewed, unsentViewed, opensUnsaved }: Props) {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [syncError, setSyncError] = useState("");
  const [viewError, setViewError] = useState("");
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [loading, setLoading] = useState(false), [recovering, setRecovering] = useState(false);
  const guard = useRef({ generation: 0, controller: new AbortController() });
  const stored = useRef<WorkspaceSnapshot | null>(null), base = useRef<SavedWorkspaceState>({ activeSearchId: null, drafts: {} });
  const invalidatedSearch = useRef<{ id: string; revision: number } | null>(null);
  const heldConflict = useRef<Conflict | null>(null), ready = useRef(false);
  const readUnderWay = useRef(false);
  const reading = useRef<Promise<void> | null>(null), saving = useRef<Promise<void> | null>(null);
  const sendingViewed = useRef(new Map<string, Promise<boolean>>());
  // A signed-out reader has nothing on the server before the first draft or search. A position opened
  // earlier, on a company's page, is marked in the page and sent once there is a workspace to hold it.
  // Worked out when asked, because a save can have just created the workspace. A search that the server
  // no longer has, kept here for review, holds nothing: a mark sent for it would end the session.
  const owns = useCallback((): boolean => scope === "account" || scope === "visitor" && (current.current.searches.some(search => search.id !== invalidatedSearch.current?.id)
    || (stored.current ? stored.current.revision > 0 || stored.current.viewed.length > 0 || stored.current.recoveredDrafts.length > 0 : hasVisitor)), [scope, hasVisitor, current]);
  const owned = owns();
  const lastSaveAt = useRef(0);
  const reclaimed = useRef(false);
  const recoveredCreate = useRef<RecoveredCreate | null>(null);
  const opening = useRef(opensUnsaved);
  const pendingDeletion = useRef<SavedWorkspaceState | null>(null), refreshingDeletion = useRef<Promise<void> | null>(null);
  // The next list from the server tells whether it happened.
  const unansweredDeletion = useRef<UnansweredDeletion | null>(null);
  const [deletionUnanswered, setDeletionUnanswered] = useState(false);
  const refused = useRef(false);
  const noteDeletion = useCallback((deletion: UnansweredDeletion | null) => {
    unansweredDeletion.current = deletion; setDeletionUnanswered(deletion !== null);
    refused.current = false;
  }, []);
  const renewingVisitor = useRef(false);
  const renewVisitor = useCallback(async () => {
    renewingVisitor.current = true;
    try { await onVisitorRebootstrap(); }
    finally { renewingVisitor.current = false; }
  }, [onVisitorRebootstrap]);
  const project = useCallback(() => {
    const local = savedWorkspace(current.current,
      scope === "visitor" && (!hasVisitor || reclaimed.current) && stored.current?.revision === 0 && current.current.searches.length === 0
        && stored.current.viewed.length === 0 && stored.current.recoveredDrafts.length === 0);
    // A lost create keeps its field visible for same-key retry. Its unchanged
    // preflight text is already durable; only subsequent edits are new writes.
    return storedView(local, recoveredCreate.current);
  }, [current, scope, hasVisitor]);
  const valid = (generation: number) => guard.current.generation === generation && !guard.current.controller.signal.aborted;
  const noteSnapshot = useCallback((next: WorkspaceSnapshot) => {
    stored.current = next; setSnapshot(next);
    setViewed(previous => new Set([...previous, ...next.viewed.map(item => item.jobId)]));
  }, [setViewed]);
  // The first save makes a signed-out reader a visitor, whose searches end at a deadline. A failed read is repeated after the next save.
  useEffect(() => {
    if (scope === "visitor" && !hasVisitor && snapshot && snapshot.revision > 0) void client.learnVisitor().catch(() => {});
  }, [client, scope, hasVisitor, snapshot?.revision]);
  // The stored state that this tab's edits started from. Reading again keeps it while a question is
  // open, so that a draft this tab never touched follows the other tab. The first read has none.
  const knownBase = () => stored.current ? heldConflict.current?.base ?? base.current : null;
  /** Drops a search the server has deleted from the page and from the saved copy, before anything else is saved. */
  const forgetSearch = useCallback((id: string, onDeleted: () => void) => {
    noteDeletion(null);
    onDeleted();
    base.current = withoutSearch(base.current, id);
    if (recoveredCreate.current) recoveredCreate.current = { local: withoutSearch(recoveredCreate.current.local, id), remote: withoutSearch(recoveredCreate.current.remote, id) };
  }, [noteDeletion]);
  const textOf = useCallback((id: string) => current.current.drafts[id] ?? current.current.searches.find(search => search.id === id)?.query ?? "", [current]);
  const read = useCallback(async (creation?: { id: string; submitted: string }, preserveCurrent = false, rebase?: SavedWorkspaceState) => {
    if (!scope) return;
    const generation = guard.current.generation, signal = guard.current.controller.signal;
    const started = serial.current;
    let initialStored = rebase ?? base.current, questionBase = rebase ?? knownBase();
    setLoading(true); ready.current = false; readUnderWay.current = true;
    try {
      const [searches, remote] = await Promise.all([client.listSearches(signal, scope), client.getWorkspace(scope, signal)]);
      if (!valid(generation)) return;
      const deletion = unansweredDeletion.current;
      let invalidated = invalidatedSearch.current;
      if (deletion && !searches.some(search => search.id === deletion.id)) {
        // Text written since the deletion is kept for review, like edits to any search that is gone.
        const written = textOf(deletion.id) !== deletion.text && current.current.searches.find(search => search.id === deletion.id);
        if (written) invalidated = { id: written.id, revision: written.revision };
        else {
          forgetSearch(deletion.id, deletion.onDeleted);
          initialStored = withoutSearch(initialStored, deletion.id);
          if (questionBase) questionBase = withoutSearch(questionBase, deletion.id);
        }
        reclaimed.current = scope === "visitor" && remote.revision === 0;
      }
      noteDeletion(null);
      // Nothing was stored yet that the opening edits could be compared with.
      const atSignIn = opening.current, rebaseStored = atSignIn ? undefined : rebase;
      const local = savedWorkspace(current.current);
      const projected = storedView(local, recoveredCreate.current);
      const edited = preserveCurrent || atSignIn || started !== serial.current || fingerprint(local) !== fingerprint(base.current);
      const canonical = reconcileInvalidatedSearch(current.current, searches, invalidated);
      // A question about two copies waits for the reader's answer while they still differ.
      const unanswered = !!heldConflict.current && Object.entries(projected.drafts).some(([id, text]) => remote.state.drafts[id] !== undefined && remote.state.drafts[id] !== text);
      const clashes = canonical.orphaned || unanswered || (rebaseStored
        ? draftsClash(initialStored, projected, remote.state)
        : edited && Object.entries(local.drafts).some(([id, text]) => remote.state.drafts[id] !== undefined && remote.state.drafts[id] !== text
        && !(creation && remote.state.drafts[id] === initialStored.drafts[id]) && !(creation?.id === id && remote.state.drafts[id] === creation.submitted)));
      // Merge actual saved-state deltas first, then retain only the transient
      // unresolved-request footprint that is still needed for same-key retry.
      const merged = rebaseStored && !clashes
        ? mergeWorkspaceEdits(projected, local, mergeWorkspaceEdits(initialStored, projected, remote.state)) : remote.state;
      const saved = stored.current ? keepingOpen(merged, current.current.selectedId, canonical.searches) : merged;
      if (scope === "visitor" && remote.revision === 0 && !searches.length) {
        // Nothing is stored for this visitor. Positions opened under a retired one wait for the next workspace.
        setViewError("");
      }
      // While the question is open, every read compares with its base. The account's own drafts from before a
      // sign-in are not in it: this page never started from them, so they stay a clash until the reader chooses.
      const held = clashes ? { remote, searches, base: (atSignIn ? null : questionBase) ?? withoutClashes(remote.state, local), atSignIn: atSignIn || heldConflict.current?.atSignIn === true } : null;
      base.current = remote.state; ready.current = true; readUnderWay.current = false; opening.current = false;
      heldConflict.current = held;
      // A deleted search under review stays noted, so that reading again keeps the review.
      if (canonical.orphaned) invalidatedSearch.current = invalidated;
      else if (invalidated === invalidatedSearch.current) invalidatedSearch.current = null;
      // Drawn at once: a field focused between the change and its drawing would still show the old
      // text, and the reader's typing would be added to the stored text instead of replacing it.
      flushSync(() => {
        noteSnapshot(remote);
        apply({ type: "restored", searches: canonical.searches, saved, preserveLocal: rebaseStored ? clashes : edited, defaultSelection: remote.revision === 0, authoritative: canonical.authoritative });
        setConflict(held); setSyncError("");
      });
    } catch (error) {
      if (valid(generation) && !isAbortError(error)) setSyncError(`Saved workspace unavailable. ${errorText(error)}`);
    } finally { if (valid(generation)) { readUnderWay.current = false; setLoading(false); } }
  }, [client, scope, owner, current, serial, apply, noteSnapshot, noteDeletion, forgetSearch, textOf]);
  /** Reads again and keeps the edits made here. Until a read has succeeded there is nothing to compare them with. */
  const readAgain = useCallback(() => {
    const known = knownBase();
    return known ? read(undefined, true, known) : read();
  }, [read]);
  useEffect(() => {
    const controller = new AbortController(), generation = guard.current.generation + 1;
    guard.current = { generation, controller };
    invalidatedSearch.current = null;
    stored.current = null; ready.current = false; saving.current = null;
    lastSaveAt.current = 0; base.current = { activeSearchId: null, drafts: {} };
    reclaimed.current = false;
    recoveredCreate.current = null;
    pendingDeletion.current = null; refreshingDeletion.current = null; noteDeletion(null);
    sendingViewed.current.clear(); heldConflict.current = null; setConflict(null); setSnapshot(null); setViewError("");
    if (scope) reading.current = read();
    return () => { controller.abort(); ready.current = false; };
  }, [scope, owner, noteDeletion, read]);
  /** Reads the workspace again after a failed read or deletion, and keeps newer local edits. A failure stays visible and blocks writes. */
  const reconnect = useCallback((): Promise<void> => {
    const generation = guard.current.generation;
    const work = async () => {
      // The deletion may have retired the visitor along with their last search.
      if (scope === "visitor" && unansweredDeletion.current) {
        setLoading(true);
        try { await renewVisitor(); }
        catch (error) {
          if (valid(generation)) { setLoading(false); if (!isAbortError(error)) setSyncError(errorText(error)); }
          return;
        }
        if (!valid(generation)) return;
      }
      await readAgain();
    };
    return reading.current = work();
  }, [scope, renewVisitor, readAgain]);
  const refreshOwnedDeletion = useCallback(async (): Promise<void> => {
    const transition = pendingDeletion.current;
    if (!transition) return;
    if (refreshingDeletion.current) return refreshingDeletion.current;
    const generation = guard.current.generation;
    ready.current = false; setLoading(true);
    const work = async () => {
      // A successful owned DELETE can reclaim its visitor even when this
      // browser's list is stale. Renew before either private hydration read.
      if (scope === "visitor") await renewVisitor();
      if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
      await read(undefined, true, transition);
      if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
      if (!ready.current) throw new Error("Reconnect the saved workspace before continuing.");
      if (recoveredCreate.current) recoveredCreate.current.remote = base.current;
      reclaimed.current = scope === "visitor" && stored.current?.revision === 0;
      pendingDeletion.current = null;
    };
    const running = work().catch(error => {
      if (valid(generation)) { ready.current = false; if (!isAbortError(error)) setSyncError(errorText(error)); }
      throw error;
    }).finally(() => { if (valid(generation)) { refreshingDeletion.current = null; setLoading(false); } });
    refreshingDeletion.current = running; reading.current = running;
    return running;
  }, [scope, renewVisitor, read]);
  /** A deletion or its renewal is unfinished here, so the server may have retired this visitor on this page's own request. */
  const mayRetireVisitor = useCallback(() => scope === "visitor" && (unansweredDeletion.current !== null || pendingDeletion.current !== null), [scope]);
  /** The server refused this visitor. Whether it is the first time since the last deletion was settled; a second one is final. */
  const visitorRefused = useCallback(() => {
    const first = !refused.current;
    refused.current = true;
    return first;
  }, []);
  /** After a session check: finishes an acknowledged deletion, or reconciles a possibly committed interrupted save. Newer local edits stay. */
  const continueWorkspace = useCallback(() => {
    if (pendingDeletion.current) void refreshOwnedDeletion().catch(() => {});
    else reading.current = readAgain();
  }, [refreshOwnedDeletion, readAgain]);
  useEffect(() => client.onSessionResumed(() => {
    if (!scope || guard.current.controller.signal.aborted || renewingVisitor.current) return;
    continueWorkspace();
  }), [client, scope, continueWorkspace]);
  /** Answers whether the mark is settled and never rejects: one that fails stays unsent with a notice. */
  const sendViewed = useCallback((jobId: string): Promise<boolean> => {
    // While a visitor's workspace is read again, the known one may be retired. The mark goes out after the read.
    if (!scope || scope === "visitor" && readUnderWay.current || !owns()) return Promise.resolve(false);
    const running = sendingViewed.current.get(jobId);
    if (running) return running;
    const generation = guard.current.generation, signal = guard.current.controller.signal;
    const request = client.markViewed(jobId, scope, signal).then(() => {
      if (valid(generation)) { unsentViewed.delete(jobId); if (!unsentViewed.size) setViewError(""); }
      return true;
    }, error => {
      // Forgotten meanwhile, when the session ended: the next reader must not get it back.
      if (!valid(generation) || !unsentViewed.delete(jobId)) return false;
      if (error instanceof ApiError && error.status === 404) {
        setViewError("This position is no longer available to sync.");
        return true;
      }
      // Behind the others, so that a mark that keeps failing does not hold them back.
      unsentViewed.add(jobId);
      if (!isAbortError(error)) setViewError(`Viewed status is not synced yet. ${errorText(error)}`);
      return false;
    }).finally(() => { if (valid(generation)) sendingViewed.current.delete(jobId); });
    sendingViewed.current.set(jobId, request);
    return request;
  }, [client, scope, owner, unsentViewed, owns]);
  const save = useCallback(async (): Promise<void> => {
    if (!scope) return;
    if (saving.current) return saving.current;
    const generation = guard.current.generation, signal = guard.current.controller.signal;
    const work = async () => {
      await reading.current;
      if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
      if (pendingDeletion.current || !ready.current || !stored.current) throw new Error("Reconnect the saved workspace before continuing.");
      if (heldConflict.current) throw new Error("Review the draft conflict before continuing. Your unsaved text is still here.");
      if (valid(generation)) {
        const next = project();
        if (fingerprint(next) === fingerprint(base.current)) return;
        const clearing = scope === "visitor" && stored.current.revision > 0 && next.activeSearchId === null
          && current.current.searches.length === 0 && stored.current.viewed.length === 0 && stored.current.recoveredDrafts.length === 0
          && Object.values(next.drafts).every(text => text.length === 0);
        try {
          lastSaveAt.current = Date.now();
          const updated = await client.saveWorkspace(scope, next, stored.current.revision, signal, clearing);
          if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
          noteSnapshot(updated); base.current = updated.state; setSyncError("");
          reclaimed.current = clearing && updated.revision === 0;
          if (reclaimed.current) {
            recoveredCreate.current = null;
            // Canonical revision zero is the response bound to our successful
            // clear. Renew its stale hint without remounting newer typed text.
            await renewVisitor();
            if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
            reading.current = read(); await reading.current;
          }
        } catch (error) {
          if (clearing && valid(generation) && error instanceof ApiError && (error.status === 0 || error.status === 401 || error.status >= 500 || error.code === "invalid_response")) {
            // A committed clear may lose its entire reply. Obtain a current
            // hint, then inspect real storage before another private write.
            await renewVisitor();
            if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
            reading.current = read(); await reading.current;
            if (ready.current && stored.current && (stored.current.revision === 0 || fingerprint(stored.current.state) === fingerprint(next))) {
              reclaimed.current = stored.current.revision === 0;
              if (reclaimed.current) recoveredCreate.current = null;
              return;
            }
          }
          if (valid(generation) && error instanceof ApiError && (
            error.status === 409 && error.code === "revision_conflict"
            || error.status === 404 && error.code === "not_found"
            || error.status === 400 && error.code === "invalid_input"
          )) {
            const [remote, searches] = await Promise.all([client.getWorkspace(scope, signal), client.listSearches(signal, scope)]);
            if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError");
            const held = { remote, searches, base: base.current, atSignIn: false };
            const known = new Set(searches.map(search => search.id));
            if (error.status === 409 && fingerprint(remote.state) === fingerprint(next)
              && (next.activeSearchId === null || known.has(next.activeSearchId))
              && Object.keys(next.drafts).every(id => id === "new" || known.has(id))
              && !deletedSearchDrafts(held, current.current).length) {
              // A save can commit before its reply is lost. A retry then has an
              // old revision even though its complete payload is already stored.
              // Advance only the saved base; newer typing still needs its flush.
              noteSnapshot(remote); base.current = remote.state; setSyncError("");
              return;
            }
            const local = savedWorkspace(current.current), projected = project();
            if (error.status === 409 && !deletedSearchDrafts(held, current.current).length && !draftsClash(held.base, projected, remote.state)) {
              // Each side changed something else. Both changes stay, and the next save stores them over the new revision.
              const merged = mergeWorkspaceEdits(projected, local, mergeWorkspaceEdits(held.base, projected, remote.state));
              const newest = searches.map(search => {
                const here = current.current.searches.find(other => other.id === search.id);
                return here && here.revision >= search.revision ? here : search;
              });
              base.current = remote.state;
              if (recoveredCreate.current) recoveredCreate.current.remote = remote.state;
              flushSync(() => {
                noteSnapshot(remote);
                apply({ type: "restored", searches: newest, saved: keepingOpen(merged, current.current.selectedId, newest), preserveLocal: false, authoritative: true });
                setSyncError("");
              });
              return;
            }
            // A removed search can fail ownership validation before the server
            // reaches its revision check. Only turn that error into a conflict
            // when the authoritative list actually confirms a missing search.
            if (error.status !== 409 && !deletedSearchDrafts(held, current.current).length) throw error;
            noteSnapshot(remote); heldConflict.current = held; setConflict(held);
            throw new Error("This workspace changed in another tab. Review both copies before saving.");
          }
          throw error;
        }
      }
    };
    const running = work().catch(error => {
      if (valid(generation) && !isAbortError(error)) setSyncError(errorText(error));
      throw error;
    }).finally(() => { if (valid(generation)) saving.current = null; });
    saving.current = running;
    return running;
  }, [client, scope, owner, current, noteSnapshot, project, renewVisitor, read]);
  /** Whether the page holds nothing but the kept text. Saving it unasked would start a new visitor. */
  const onlyKeptText = useCallback(() => !!keptText && scope === "visitor" && !hasVisitor
    && fingerprint(savedWorkspace(current.current)) === fingerprint({ activeSearchId: null, drafts: { new: keptText } }), [keptText, scope, hasVisitor, current]);
  useEffect(() => {
    if (!scope || !ready.current || heldConflict.current || onlyKeptText()) return;
    // Autosave uses at most twelve writes per minute; deliberate submission and
    // sign-in can flush immediately without waiting for this background cadence.
    const timer = setTimeout(() => { void save().catch(() => {}); }, Math.max(800, 5000 - (Date.now() - lastSaveAt.current)));
    return () => clearTimeout(timer);
  }, [scope, state.drafts, state.selectedId, state.searches, snapshot?.revision, save, onlyKeptText]);
  const flush = useCallback(async (signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    if (pendingDeletion.current) await refreshOwnedDeletion();
    await save();
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    // An older autosave may have been in flight when the caller requested the
    // flush. Save the latest edits once more, rather than sending credentials
    // with a draft still waiting behind that request.
    if (ready.current && fingerprint(project()) !== fingerprint(base.current)) await save();
    // Marks travel with the drafts so that sign-in moves them too. One that fails never holds back the caller.
    const waiting = [...unsentViewed].filter(jobId => !sendingViewed.current.has(jobId)).slice(0, VIEWED_PER_FLUSH);
    await Promise.all([...sendingViewed.current.keys(), ...waiting].map(sendViewed));
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    if (ready.current && fingerprint(project()) !== fingerprint(base.current)) throw new Error("Your latest edits are still being saved. Please try again.");
  }, [save, sendViewed, unsentViewed, project, refreshOwnedDeletion]);
  // A sign-in moves the stored workspace into the account. A failed save does not stop it: the edits
  // that are not stored are returned, for the account's workspace to open with. An open conflict stops
  // it, because only the reader can settle that. So does a search deletion without an answer: text written
  // since may belong to a search that is gone, and reading again shows it for review.
  const flushBeforeSignIn = useCallback(async (signal: AbortSignal): Promise<SavedWorkspaceState | null> => {
    try { await flush(signal); }
    catch (error) { if (signal.aborted || isAbortError(error) || heldConflict.current || unansweredDeletion.current) throw error; }
    return unsavedEdits(base.current, project());
  }, [flush, project]);
  // During a conflict the server holds the other tab's copy, whatever was saved from here before.
  const unsavedTexts = useCallback(() => textsMissingIn(current.current.drafts, heldConflict.current?.remote.state ?? base.current), [current]);
  /** Whether a mark that could be stored is not. One without a workspace to hold it stays in the page. */
  const marksUnsent = useCallback(() => unsentViewed.size > 0 && owns(), [unsentViewed, owns]);
  const retry = () => {
    if (pendingDeletion.current || ready.current) void flush().catch(() => {});
    else void reconnect();
  };
  // The reader leaves the text field. While a question or the message of a failed read is shown, another
  // message would move its buttons away from the pointer that is pressing them, and the click would be lost.
  const saveOnLeave = () => {
    if (heldConflict.current || syncError && !ready.current && !loading && !pendingDeletion.current || onlyKeptText()) return;
    void flush().catch(() => {});
  };
  /** Settles as soon as the server has deleted the search; the workspace is read again after that. */
  const deleteOwnedSearch = async (id: string, onDeleted: () => void) => {
    if (!scope) throw new Error("Reconnect before changing saved searches.");
    const generation = guard.current.generation;
    const check = () => { if (!valid(generation)) throw new DOMException("Workspace changed", "AbortError"); };
    await reading.current?.catch(() => {});
    check();
    if (!ready.current && !pendingDeletion.current) {
      // An earlier deletion or read failed. Read what the server has before writing to it.
      // Asked for again, the deletion includes what was written since.
      if (unansweredDeletion.current?.id === id) unansweredDeletion.current.text = textOf(id);
      await reconnect();
      check();
    }
    if (current.current.deletedIds.has(id)) return;
    await flush();
    check();
    let release: () => void = () => {};
    reading.current = new Promise<void>(resolve => { release = resolve; });
    ready.current = false; setLoading(true);
    noteDeletion({ id, text: textOf(id), onDeleted });
    try {
      await client.deleteSearch(id, guard.current.controller.signal, scope).catch(error => {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      });
      check();
      forgetSearch(id, onDeleted);
      pendingDeletion.current = base.current;
    } catch (error) {
      if (valid(generation)) {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401) noteDeletion(null);
        if (!isAbortError(error)) setSyncError(errorText(error));
        setLoading(false);
      }
      release();
      throw error;
    }
    // The deletion itself succeeded. A failed refresh stays visible and
    // blocks writes; Retry saving must resume this renewal, not a stale read.
    void refreshOwnedDeletion().catch(() => {}).finally(release);
  };
  useEffect(() => {
    const leave = () => { if (!onlyKeptText()) void flush().catch(() => {}); };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [flush, onlyKeptText]);
  const resolveConflict = (choice: "local" | "saved") => {
    const held = heldConflict.current;
    if (!held) return;
    if (choice === "local" && deletedSearchDrafts(held, current.current).length) return;
    const known = new Set(held.searches.map(search => search.id));
    const remote = {
      activeSearchId: held.remote.state.activeSearchId && known.has(held.remote.state.activeSearchId) ? held.remote.state.activeSearchId : null,
      drafts: Object.fromEntries(Object.entries(held.remote.state.drafts).filter(([id]) => id === "new" || known.has(id))),
    };
    const saved = keepingOpen(choice === "saved" ? remote : mergeWorkspaceEdits(held.base, savedWorkspace(current.current), remote), current.current.selectedId, held.searches);
    recoveredCreate.current = null; invalidatedSearch.current = null;
    heldConflict.current = null; setConflict(null); base.current = held.remote.state;
    apply({ type: "restored", searches: held.searches, saved, preserveLocal: false, authoritative: true });
    setSyncError("");
    // The question may have outlived a failed read. Nothing is saved before the stored copies are read again.
    if (!ready.current) retry();
    if (choice === "local") queueMicrotask(() => { void save().catch(() => {}); });
  };
  const recover = async (draftId: string, action: "use" | "discard") => {
    if (!scope || recovering) return;
    const generation = guard.current.generation;
    setRecovering(true);
    try {
      await flush();
      if (!stored.current || !valid(generation)) return;
      const next = await client.recoverDraft(scope, draftId, action, stored.current.revision, guard.current.controller.signal);
      if (!valid(generation)) return;
      noteSnapshot(next); base.current = next.state;
      recoveredCreate.current = null;
      apply({ type: "restored", searches: current.current.searches, saved: next.state, preserveLocal: false });
      setSyncError("");
      return true;
    } catch (error) {
      if (valid(generation) && !isAbortError(error)) {
        setSyncError(errorText(error));
        if (error instanceof ApiError && error.status === 409 && error.code === "revision_conflict") reading.current = read();
      }
      return false;
    } finally { if (valid(generation)) setRecovering(false); }
  };
  const markViewed = useCallback((jobId: string) => {
    if (viewed.has(jobId) && !unsentViewed.has(jobId)) return;
    setViewed(previous => new Set([...previous, jobId]));
    unsentViewed.add(jobId);
    void sendViewed(jobId);
  }, [viewed, setViewed, unsentViewed, sendViewed]);
  // Marks kept from before the workspace, and those a sign-in or a session check cut off. Each is
  // tried once, until the server refuses a whole group.
  useEffect(() => {
    if (!owned || !snapshot) return;
    const generation = guard.current.generation;
    const work = async () => {
      const waiting = [...unsentViewed];
      while (waiting.length && valid(generation)) {
        const group = waiting.splice(0, VIEWED_PER_FLUSH).filter(jobId => unsentViewed.has(jobId));
        const settled = await Promise.all(group.map(sendViewed));
        if (group.length && !settled.includes(true)) return;
      }
    };
    void work();
  }, [owned, snapshot, unsentViewed, sendViewed]);
  // Another tab has moved a search on: read the stored copies and keep the edits made here.
  const reload = useCallback(async () => {
    const generation = guard.current.generation;
    await saving.current?.catch(() => {});
    if (!valid(generation) || !ready.current) return;
    reading.current = readAgain(); await reading.current;
  }, [readAgain]);
  const refreshAfterCreate = async (creation?: { id: string; submitted: string }, unresolvedSubmitted?: string) => {
    const generation = guard.current.generation;
    const local = savedWorkspace(current.current);
    await saving.current?.catch(() => {});
    if (!valid(generation)) return;
    if (creation) recoveredCreate.current = null;
    reading.current = read(creation, !creation);
    await reading.current;
    if (!creation && unresolvedSubmitted !== undefined && valid(generation) && ready.current) {
      // Bind this baseline to the raw text flushed for this exact request. Do
      // not identify its search by matching query text or discard newer typing.
      recoveredCreate.current = { local: { ...local, drafts: { ...local.drafts, new: unresolvedSubmitted } }, remote: base.current };
    }
  };
  return { invalidateAcceptedSearch: (id: string, revision: number) => { invalidatedSearch.current = { id, revision }; }, flush, flushBeforeSignIn, unsavedTexts, marksUnsent, saveOnLeave, deleteOwnedSearch, deletionUnanswered, mayRetireVisitor, visitorRefused, visitorRetired: continueWorkspace, refreshAfterCreate, reload, syncError: syncError || viewError, conflict, deletedSearchDrafts: conflict ? deletedSearchDrafts(conflict, state) : [], resolveConflict, recoveredDrafts: snapshot?.recoveredDrafts ?? [], recover, recovering, loading, markViewed,
    retry };
}
