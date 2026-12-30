// Pure workspace transitions keep accepted criteria separate from unsubmitted drafts.
import type { SavedWorkspaceState, Search, SearchProposal } from "../../api/types.ts";
export interface Workspace {
  searches: Search[];
  selectedId: string | null;
  drafts: Record<string, string>;
  status: string;
  /** When what the status says happened, if that was before it is shown. */
  statusSince: number | null;
  busy: boolean;
  deletedIds: ReadonlySet<string>;
}
/** `unsaved` holds edits this page could not store before the sign-in that opened this workspace. */
export const emptyWorkspace = (unsaved: SavedWorkspaceState | null = null): Workspace => ({
  searches: [],
  selectedId: unsaved?.activeSearchId ?? null,
  drafts: { ...unsaved?.drafts },
  status: "",
  statusSince: null,
  busy: false,
  deletedIds: new Set(),
});
export const selectedSearch = (state: Workspace): Search | undefined =>
  state.searches.find((search) => search.id === state.selectedId);
export const draftKey = (id: string | null): string => id ?? "new";
// The unsaved search is listed as a tab beside saved searches while it is
// selected or holds a draft. The first search has no tab list.
export const hasUnsavedTab = (state: Workspace): boolean =>
  state.searches.length > 0 && (state.selectedId === null || state.drafts.new !== undefined);
export const queryText = (state: Workspace): string =>
  state.drafts[draftKey(state.selectedId)] ??
  selectedSearch(state)?.query ??
  "";
// The question a search waits with. It belongs to one revision and one text.
export function currentProposal(state: Workspace): SearchProposal | null {
  const search = selectedSearch(state);
  if (!search?.proposal) return null;
  const { searchId, expectedRevision, query } = search.proposal;
  return searchId === search.id && expectedRevision === search.revision && query.trim() === queryText(state).trim() ? search.proposal : null;
}
// Opening a tab shows nothing of the tab before.
const opened = (state: Workspace, selectedId: string | null): Workspace => ({ ...state, selectedId, status: "", statusSince: null, busy: false });
// A search keeps its place among the tabs; a new one comes last.
const withSearch = (searches: Search[], search: Search): Search[] =>
  searches.some(item => item.id === search.id) ? searches.map(item => item.id === search.id ? search : item) : [...searches, search];
export function savedWorkspace(state: Workspace, omitEmptyNew = false): SavedWorkspaceState {
  const ids = new Set(state.searches.map(search => search.id));
  return {
    activeSearchId: state.selectedId && ids.has(state.selectedId) ? state.selectedId : null,
    drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id, text]) => id === "new" ? !omitEmptyNew || text.length > 0 : ids.has(id)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  };
}
/** The texts on this page that are missing from the stored copy. */
export const unsavedTexts = (drafts: Record<string, string>, stored: SavedWorkspaceState) =>
  Object.entries(drafts).filter(([id, text]) => text.trim() !== '' && text !== stored.drafts[id]).map(([, text]) => text);
/** The drafts that differ from the stored copy, with the selection, or null when there are none. */
export function unsavedEdits(stored: SavedWorkspaceState, local: SavedWorkspaceState): SavedWorkspaceState | null {
  const drafts = Object.fromEntries(Object.entries(local.drafts).filter(([id, text]) => text !== (stored.drafts[id] ?? "")));
  return Object.keys(drafts).length ? { activeSearchId: local.activeSearchId, drafts } : null;
}
/** The stored copy without the drafts whose text differs here. */
export function withoutClashes(stored: SavedWorkspaceState, local: SavedWorkspaceState): SavedWorkspaceState {
  return { ...stored, drafts: Object.fromEntries(Object.entries(stored.drafts).filter(([id, text]) => local.drafts[id] === undefined || local.drafts[id] === text)) };
}
// Only this browser's changes replace a newer stored copy after explicit review.
export function mergeWorkspaceEdits(base: SavedWorkspaceState, local: SavedWorkspaceState, remote: SavedWorkspaceState): SavedWorkspaceState {
  const drafts = { ...remote.drafts };
  for (const id of new Set([...Object.keys(base.drafts), ...Object.keys(local.drafts)])) {
    if (base.drafts[id] === local.drafts[id]) continue;
    if (local.drafts[id] === undefined) delete drafts[id];
    else drafts[id] = local.drafts[id];
  }
  return { activeSearchId: local.activeSearchId !== base.activeSearchId ? local.activeSearchId : remote.activeSearchId, drafts };
}
// A stream's invalid revision is reconciled canonically without dropping other
// in-flight searches. Real edits to a deleted search stay in explicit recovery.
export function reconcileInvalidatedSearch(state: Workspace, remote: Search[], invalidated: { id: string; revision: number } | null) {
  const local = invalidated && state.searches.find(search => search.id === invalidated.id && search.revision <= invalidated.revision);
  if (!local) return { searches: remote, authoritative: false, orphaned: false };
  const byId = new Map(remote.map(search => [search.id, search]));
  for (const search of state.searches) {
    if (search.id === local.id) continue;
    const saved = byId.get(search.id);
    if (!saved || search.revision >= saved.revision) byId.set(search.id, search);
  }
  const orphaned = !byId.has(local.id) && state.drafts[local.id] !== undefined && state.drafts[local.id] !== local.query;
  if (orphaned) {
    const retained = { ...local, status: 'unavailable' };
    delete retained.proposal;
    if (retained.draft) retained.draft = { ...retained.draft, taskId: null, status: 'interrupted' };
    byId.set(local.id, retained);
  }
  return { searches: [...byId.values()], authoritative: true, orphaned };
}
export type Action =
  | { type: "busy"; value: boolean }
  | { type: "loaded"; searches: Search[] }
  | { type: "restored"; searches: Search[]; saved: SavedWorkspaceState; preserveLocal: boolean; defaultSelection?: boolean; authoritative?: boolean }
  | { type: "submitted"; search: Search; previousId: string | null }
  | { type: "optionsSaved"; search: Search }
  | { type: "followsChanged"; search: Search }
  | { type: "taskFailed"; id: string }
  | { type: "editing" }
  | { type: "query"; value: string }
  | { type: "select"; id: string | null }
  | { type: "new" }
  | { type: "discardNew" }
  | { type: "status"; text: string; since?: number | undefined; busy?: boolean }
  | { type: "proposal"; proposal: SearchProposal }
  | {
      type: "accepted";
      search: Search;
      submitted: string;
      previousId: string | null;
      confirmed?: boolean;
    }
  | { type: "deleted"; id: string };
export function workspaceReducer(state: Workspace, action: Action): Workspace {
  switch (action.type) {
    case "busy":
      return { ...state, busy: action.value };
    case "restored": {
      const merged = action.authoritative
        ? { ...state, searches: action.searches.filter(search => !state.deletedIds.has(search.id)) }
        : workspaceReducer(state, { type: "loaded", searches: action.searches });
      const drafts = { ...action.saved.drafts };
      for (const search of merged.searches)
        if (search.draft && drafts[search.id] === undefined) drafts[search.id] = search.draft.query;
      if (action.preserveLocal) Object.assign(drafts, state.drafts);
      const selectedId = action.preserveLocal ? state.selectedId
        : action.saved.activeSearchId ?? (action.defaultSelection && drafts.new === undefined ? merged.selectedId : null);
      const selected = merged.searches.find(search => search.id === selectedId);
      return { ...merged, drafts, selectedId: selected?.id ?? null };
    }
    case "submitted": {
      const drafts = { ...state.drafts }, key = draftKey(action.previousId);
      if (action.previousId === null) {
        drafts[action.search.id] = drafts.new ?? action.search.query;
        delete drafts.new;
      } else if (drafts[key] === undefined) drafts[key] = action.search.query;
      return { ...state, searches: withSearch(state.searches, action.search), drafts,
        selectedId: state.selectedId === action.previousId ? action.search.id : state.selectedId };
    }
    case "optionsSaved":
    case "followsChanged": {
      const previous = state.searches.find(search => search.id === action.search.id);
      if (!previous || previous.revision > action.search.revision) return state;
      const next = { ...state, searches: withSearch(state.searches, action.search) };
      if (state.selectedId !== action.search.id) return next;
      // A changed follow has ended the check of this search on the server.
      if (action.type === "followsChanged") return opened(next, action.search.id);
      return { ...next, status: "Search options saved.", statusSince: null };
    }
    case "taskFailed":
      return { ...state, searches: state.searches.map(search => search.id === action.id && search.draft
        ? { ...search, draft: { ...search.draft, status: "failed" } } : search) };
    case "loaded": {
      const byId = new Map(
        action.searches
          .filter((search) => !state.deletedIds.has(search.id))
          .map((search) => [search.id, search]),
      );
      for (const local of state.searches) {
        const remote = byId.get(local.id);
        if (!remote || local.revision >= remote.revision)
          byId.set(local.id, local);
      }
      const searches = [...byId.values()];
      return {
        ...state,
        searches,
        selectedId:
          state.selectedId &&
          searches.some((search) => search.id === state.selectedId)
            ? state.selectedId
            : state.drafts.new !== undefined
              ? null
              : (searches.find((search) => search.status === "ready")?.id ??
                null),
      };
    }
    case "editing": {
      const key = draftKey(state.selectedId);
      // Claim the displayed draft before native text insertion can race hydration.
      return state.drafts[key] !== undefined
        ? state
        : { ...state, drafts: { ...state.drafts, [key]: queryText(state) } };
    }
    case "query":
      return {
        ...state,
        drafts: { ...state.drafts, [draftKey(state.selectedId)]: action.value },
      };
    case "select":
      return opened(state, action.id);
    case "new":
      return opened({ ...state, drafts: { ...state.drafts, new: state.drafts.new ?? "" } }, null);
    case "discardNew": {
      if (!hasUnsavedTab(state)) return state;
      const drafts = { ...state.drafts };
      delete drafts.new;
      if (state.selectedId !== null) return { ...state, drafts };
      return opened({ ...state, drafts }, state.searches.at(-1)?.id ?? null);
    }
    case "status":
      return {
        ...state,
        status: action.text,
        statusSince: action.since ?? null,
        ...(action.busy === undefined ? {} : { busy: action.busy }),
      };
    case "proposal":
      return { ...state, ...(state.selectedId === action.proposal.searchId ? { status: "", statusSince: null, busy: false } : {}),
        searches: state.searches.map(search => search.id === action.proposal.searchId ? { ...search, proposal: action.proposal } : search) };
    case "accepted": {
      const drafts = { ...state.drafts },
        previousKey = draftKey(action.previousId);
      // Completing older work never discards text typed after its submission.
      const currentDraft = drafts[previousKey];
      if (currentDraft === undefined || currentDraft === action.submitted) {
        delete drafts[previousKey];
        delete drafts[action.search.id];
        if (currentDraft !== undefined && currentDraft !== action.search.query) drafts[action.search.id] = currentDraft;
      } else if (action.previousId === null) {
        drafts[action.search.id] = currentDraft;
        delete drafts.new;
      }
      const searches = withSearch(state.searches, action.search);
      // The reader has opened another tab meanwhile and stays there.
      if (state.selectedId !== action.previousId && state.selectedId !== action.search.id) return { ...state, searches, drafts };
      return {
        ...state,
        searches,
        selectedId: action.search.id,
        drafts,
        status: `${action.confirmed ? "Search saved with your confirmed limitations." : "Search saved."}${currentDraft !== undefined && currentDraft !== action.submitted ? " Your newer edits have not been applied." : ""}`,
        statusSince: null,
        busy: false,
      };
    }
    case "deleted": {
      const index = state.searches.findIndex((search) => search.id === action.id),
        searches = state.searches.filter((search) => search.id !== action.id),
        drafts = { ...state.drafts },
        deletedIds = new Set([...state.deletedIds, action.id]);
      delete drafts[action.id];
      if (state.selectedId !== action.id)
        return { ...state, searches, drafts, deletedIds };
      // The neighbouring tab takes the selection: the next saved search, else
      // the unsaved tab listed after the saved ones, else the previous search.
      const next = searches[index] ?? (drafts.new !== undefined ? undefined : searches.at(-1));
      return opened({ ...state, searches, drafts, deletedIds }, next?.id ?? null);
    }
  }
}
