import test from "node:test";
import assert from "node:assert/strict";
import { currentProposal, emptyWorkspace, unsavedTexts, hasUnsavedTab, queryText, workspaceReducer, mergeWorkspaceEdits, savedWorkspace, reconcileInvalidatedSearch, unsavedEdits, withoutClashes } from "./workspace.ts";
import { ageText, metadataText, salaryText, workplaceKind } from "./format.ts";
import type { Search } from "../../api/types.ts";
const search = (id = "s", revision = 1, query = "Library jobs"): Search => ({
  id,
  revision,
  query,
  title: "Library",
  status: "ready",
  requirements: [],
  warnings: [],
});
test("text counts as unsaved until the stored copy holds it", () => {
  const stored = { activeSearchId: "s", drafts: { s: "Library jobs" } };
  assert.deepEqual(unsavedTexts({ s: "Library jobs", new: " " }, stored), []);
  assert.deepEqual(unsavedTexts({ s: "Library jobs in Bern" }, stored), ["Library jobs in Bern"]);
  assert.deepEqual(unsavedTexts({ new: "Nurse" }, { activeSearchId: null, drafts: {} }), ["Nurse"]);
  // Another tab deleted the search, or replaced its draft.
  for (const drafts of [{}, { s: "Museum jobs" }]) assert.deepEqual(unsavedTexts({ s: "Library jobs" }, { activeSearchId: null, drafts }), ["Library jobs"]);
});
test("initial hydration respects an empty editor already chosen by the user", () => {
  for (const action of [
    { type: "editing" } as const,
    { type: "new" } as const,
    { type: "query", value: "" } as const,
    { type: "query", value: "   " } as const,
  ]) {
    const current = workspaceReducer(emptyWorkspace(), action);
    const loaded = workspaceReducer(current, {
      type: "loaded",
      searches: [search()],
    });
    assert.equal(loaded.selectedId, null);
    assert.equal(queryText(loaded), queryText(current));
    assert.equal(loaded.searches.length, 1);
  }
  const untouched = workspaceReducer(emptyWorkspace(), {
    type: "loaded",
    searches: [search()],
  });
  assert.equal(untouched.selectedId, "s");
  assert.equal(queryText(untouched), "Library jobs");
});
test("focusing the editor preserves its current query and warned proposal", () => {
  const loaded = workspaceReducer(emptyWorkspace(), {
    type: "loaded",
    searches: [search()],
  });
  const proposal = {
    proposalId: "p",
    searchId: "s",
    expectedRevision: 1,
    query: "Library jobs with an unsupported requirement",
    title: "Library",
    requirements: [],
    warnings: [],
  };
  const draft = workspaceReducer(loaded, { type: "query", value: proposal.query });
  const warned = workspaceReducer(draft, { type: "proposal", proposal });
  const focused = workspaceReducer(warned, { type: "editing" });
  assert.equal(currentProposal(focused), proposal);
  assert.equal(focused.selectedId, "s");
  assert.equal(queryText(focused), proposal.query);
  assert.equal(workspaceReducer(focused, { type: "editing" }), focused);
});
test("accepted work preserves text typed after submission and removes only the submitted draft", () => {
  let state = workspaceReducer(emptyWorkspace(), {
    type: "query",
    value: "Library jobs",
  });
  state = workspaceReducer(state, {
    type: "query",
    value: "Library jobs with no night shifts",
  });
  state = workspaceReducer(state, {
    type: "accepted",
    search: search(),
    submitted: "Library jobs",
    previousId: null,
  });
  assert.equal(queryText(state), "Library jobs with no night shifts");
  assert.equal(state.searches[0]?.query, "Library jobs");
  assert.match(state.status, /newer edits have not been applied/);
  const unchanged = workspaceReducer(state, {
    type: "accepted",
    search: search("s", 2, "Library jobs with no night shifts"),
    submitted: "Library jobs with no night shifts",
    previousId: "s",
  });
  assert.equal(unchanged.drafts.s, undefined);
});
test("deleting an inactive search preserves current draft, selection and pending state", () => {
  let state = workspaceReducer(emptyWorkspace(), {
    type: "loaded",
    searches: [search(), search("other")],
  });
  state = workspaceReducer(state, { type: "query", value: "Draft text" });
  state = workspaceReducer(state, { type: "busy", value: true });
  state = workspaceReducer(state, { type: "deleted", id: "other" });
  assert.equal(queryText(state), "Draft text");
  assert.equal(state.selectedId, "s");
  assert.equal(state.busy, true);
});
test("deleting the final search returns an empty workspace without regenerating a search", () => {
  const state = workspaceReducer(
    workspaceReducer(emptyWorkspace(), {
      type: "loaded",
      searches: [search()],
    }),
    { type: "deleted", id: "s" },
  );
  assert.equal(state.selectedId, null);
  assert.deepEqual(state.searches, []);
});
test("salary formatting retains source period and one-sided bounds, omitting unknown amounts", () => {
  assert.equal(
    salaryText({ min: 6000, max: null, currency: "CHF", period: "month" }),
    "CHF 6,000 / month",
  );
  assert.equal(
    salaryText({ min: null, max: 40.5, currency: "EUR", period: "hour" }),
    "Up to EUR 40.50 / hour",
  );
  assert.equal(
    salaryText({ min: null, max: null, currency: "USD", period: "year" }),
    "",
  );
});
test("result rows show salaries in thousands without rounding and drop the yearly unit", () => {
  assert.equal(salaryText({ min: 135000, max: 165000, currency: "CHF", period: "year" }, "en", { compact: true }), "CHF 135k–165k");
  assert.equal(salaryText({ min: 92500, max: null, currency: "EUR", period: "annual" }, "de", { compact: true }), "EUR 92,5k");
  assert.equal(salaryText({ min: 6000, max: 7000, currency: "CHF", period: "month" }, "en", { compact: true }), "CHF 6k–7k / month");
  assert.equal(salaryText({ min: 40.5, max: 40.5, currency: "EUR", period: "hour" }, "en", { compact: true }), "EUR 40.50 / hour");
  assert.equal(salaryText({ min: 17.25, max: 999.99, currency: "EUR", period: "hour" }, "en", { compact: true }), "EUR 17.25–999.99 / hour");
  assert.equal(salaryText({ min: 1250, max: null, currency: "CHF", period: "month" }, "en", { compact: true }), "CHF 1.25k / month");
  assert.equal(salaryText({ min: 1234.56, max: null, currency: "CHF", period: "month" }, "en", { compact: true }), "CHF 1,234.56 / month");
  assert.equal(salaryText({ min: 92550, max: null, currency: "EUR", period: "year" }, "de", { compact: true }), "EUR 92,55k");
});
test("large compact salaries read in millions only when the amount stays exact", () => {
  assert.equal(salaryText({ min: 10_000_000, max: 10_500_000, currency: "JPY", period: "year" }, "en", { compact: true }), "JPY 10m–10.5m");
  assert.equal(salaryText({ min: 1_234_000, max: null, currency: "JPY", period: "year" }, "de", { compact: true }), "JPY 1,234m");
  assert.equal(salaryText({ min: 1_234_567, max: 2_000_000, currency: "KRW", period: "year" }, "en", { compact: true }), "KRW 1,234.567k–2m");
  assert.equal(salaryText({ min: 999_000, max: 1_000_000, currency: "INR", period: "year" }, "en", { compact: true }), "INR 999k–1m");
  assert.equal(salaryText({ min: 1_000_000.5, max: null, currency: "JPY", period: "year" }, "en", { compact: true }), "JPY 1,000,000.50");
});
test("row age reads now under a minute, then minutes, hours and days", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
  assert.deepEqual([ageText(ago(0)), ageText(ago(12)), ageText(ago(300)), ageText(ago(4320))], ["now", "12m", "5h", "3d"]);
  assert.equal(ageText(ago(0), "fr"), "à l’instant");
});
test("workplace values map to their row icon and On-site label", () => {
  assert.deepEqual(["remote", "Hybrid", "on_site", "onsite", "field"].map(workplaceKind), ["remote", "hybrid", "onsite", "onsite", null]);
  assert.equal(metadataText("on_site", "en"), "On-site");
});
test("a delayed initial list cannot replace a search accepted after that list was requested", () => {
  const accepted = workspaceReducer(emptyWorkspace(), {
    type: "accepted",
    search: search("newly-created", 1),
    submitted: "Library jobs",
    previousId: null,
  });
  const delayed = workspaceReducer(accepted, { type: "loaded", searches: [] });
  assert.equal(delayed.selectedId, "newly-created");
  assert.equal(delayed.searches[0]?.revision, 1);
  const edited = workspaceReducer(delayed, {
    type: "accepted",
    search: search("newly-created", 2, "Edited jobs"),
    submitted: "Edited jobs",
    previousId: "newly-created",
  });
  const old = workspaceReducer(edited, {
    type: "loaded",
    searches: [search("newly-created", 1)],
  });
  assert.equal(old.searches[0]?.revision, 2);
});
test("a delayed list cannot resurrect a search deleted after the list started", () => {
  const accepted = workspaceReducer(emptyWorkspace(), {
    type: "accepted",
    search: search(),
    submitted: "Library jobs",
    previousId: null,
  });
  const deleted = workspaceReducer(accepted, { type: "deleted", id: "s" });
  const stale = workspaceReducer(deleted, {
    type: "loaded",
    searches: [search()],
  });
  assert.equal(stale.selectedId, null);
  assert.deepEqual(stale.searches, []);
});
test("explicit conflict review applies only local changes and preserves unrelated remote edits", () => {
  const base = { activeSearchId: null, drafts: { new: "Original", s: "Original search edit" } };
  const local = { activeSearchId: null, drafts: { new: "My edit", s: "Original search edit" } };
  const remote = { activeSearchId: "s", drafts: { new: "Other tab", s: "Unrelated newer edit", extra: "Another saved draft" } };
  assert.deepEqual(mergeWorkspaceEdits(base, local, remote), {
    activeSearchId: "s", drafts: { new: "My edit", s: "Unrelated newer edit", extra: "Another saved draft" },
  });
});
test("returning to a new search preserves its unsent draft", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "query", value: "Unsent museum search" });
  state = workspaceReducer(state, { type: "loaded", searches: [search()] });
  state = workspaceReducer(state, { type: "select", id: "s" });
  state = workspaceReducer(state, { type: "new" });
  assert.equal(queryText(state), "Unsent museum search");
});
test("an empty first editor needs no durable draft, while real text and cleared saved-search edits remain exact", () => {
  const focused = workspaceReducer(emptyWorkspace(), { type: "editing" });
  assert.deepEqual(savedWorkspace(focused), { activeSearchId: null, drafts: { new: "" } });
  assert.deepEqual(savedWorkspace(focused, true), { activeSearchId: null, drafts: {} });
  const typed = workspaceReducer(focused, { type: "query", value: "  musée jobs\nwithout night shifts  " });
  assert.equal(savedWorkspace(typed).drafts.new, "  musée jobs\nwithout night shifts  ");
  const selected = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search()] });
  const cleared = workspaceReducer(selected, { type: "query", value: "" });
  assert.equal(savedWorkspace(cleared).drafts.s, "");
});
test("accepting a canonical query retains the user's original raw draft text", () => {
  const raw = "  Library jobs  ";
  let state = workspaceReducer(emptyWorkspace(), { type: "query", value: raw });
  state = workspaceReducer(state, { type: "submitted", search: search(), previousId: null });
  state = workspaceReducer(state, { type: "accepted", search: search(), submitted: raw, previousId: "s" });
  assert.equal(queryText(state), raw);
  assert.equal(state.searches[0]?.query, "Library jobs");
});
test("pending creation preserves later typing and interrupted proposals restore without another model call", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "query", value: "Newer text" });
  state = workspaceReducer(state, { type: "submitted", previousId: null, search: { ...search(), status: "pending", revision: 0 } });
  assert.equal(state.selectedId, "s"); assert.equal(queryText(state), "Newer text");
  state = workspaceReducer(state, { type: "accepted", search: search(), submitted: "Library jobs", previousId: "s" });
  assert.equal(queryText(state), "Newer text");
  const proposal = { proposalId: "p", searchId: "s", expectedRevision: 1, query: "Visa support", title: "Library", requirements: [], warnings: [] };
  const restored = workspaceReducer(emptyWorkspace(), { type: "restored", searches: [{ ...search(), proposal }], saved: { activeSearchId: "s", drafts: { s: "Visa support" } }, preserveLocal: false });
  assert.deepEqual(currentProposal(restored), proposal);
});
test('a canonically invalidated search is removed while other in-flight searches and orphan edits stay recoverable', () => {
  const state = workspaceReducer(emptyWorkspace(), { type: 'loaded', searches: [search('deleted'), search('other')] });
  const invalidated = { id: 'deleted', revision: 1 };
  const removed = reconcileInvalidatedSearch(state, [], invalidated);
  assert.equal(removed.authoritative, true);
  assert.deepEqual(removed.searches.map(item => item.id), ['other']);
  assert.equal(removed.orphaned, false);
  const edited = workspaceReducer(state, { type: 'query', value: 'Unsent museum draft' });
  const recoverable = reconcileInvalidatedSearch(edited, [], invalidated);
  assert.equal(recoverable.orphaned, true);
  assert.equal(recoverable.searches.find(item => item.id === 'deleted')?.status, 'unavailable');
  assert.equal(queryText(edited), 'Unsent museum draft');
  const newer = { ...state, searches: [search('deleted', 2), search('other')] };
  assert.equal(reconcileInvalidatedSearch(newer, [search('deleted')], invalidated).authoritative, false);
});
test('option acknowledgements preserve newer text and invalidate only the target proposal', () => {
  const initial = { ...search(), options: { followedOnly: true, postingLanguages: ['en'] } };
  let state = workspaceReducer(emptyWorkspace(), { type: 'loaded', searches: [initial, search('other')] });
  state = workspaceReducer(state, { type: 'query', value: 'My unsent text stays exact  ' });
  const proposal = { proposalId: 'p', searchId: 's', expectedRevision: 1, query: queryText(state), title: 'Jobs', requirements: [], warnings: [] };
  state = workspaceReducer(state, { type: 'proposal', proposal });
  const updated = { ...initial, revision: 2, options: { followedOnly: true, postingLanguages: ['de-CH', 'fr'] }, draft: { query: 'Submitted work', taskId: null, status: 'interrupted' } };
  const accepted = workspaceReducer(state, { type: 'optionsSaved', search: updated });
  assert.equal(queryText(accepted), 'My unsent text stays exact  ');
  assert.equal(currentProposal(accepted), null);
  assert.deepEqual(accepted.searches.find(s => s.id === 's')?.options, updated.options);
  assert.equal(accepted.searches.find(s => s.id === 's')?.draft?.taskId, null);
  const switched = workspaceReducer(state, { type: 'select', id: 'other' });
  const late = workspaceReducer(switched, { type: 'optionsSaved', search: updated });
  assert.equal(late.selectedId, 'other');
  assert.equal(late.status, switched.status);
  assert.equal(queryText(late), 'Library jobs');
  const newer = workspaceReducer(accepted, { type: 'optionsSaved', search: initial });
  assert.equal(newer.searches.find(s => s.id === 's')?.revision, 2);
});

test('unchanged canonical option reads preserve valid clarification and ignore deleted or newer searches', () => {
  let state = workspaceReducer(emptyWorkspace(), { type: 'loaded', searches: [search()] });
  const proposal = { proposalId: 'p', searchId: 's', expectedRevision: 1, query: 'Library jobs', title: 'Library', requirements: [], warnings: [] };
  state = workspaceReducer(state, { type: 'proposal', proposal });
  assert.equal(currentProposal(workspaceReducer(state, { type: 'optionsSaved', search: { ...search(), proposal } })), proposal);
  const newer = workspaceReducer(state, { type: 'optionsSaved', search: search('s', 2) });
  assert.equal(workspaceReducer(newer, { type: 'optionsSaved', search: search() }), newer);
  const deleted = workspaceReducer(state, { type: 'deleted', id: 's' });
  assert.equal(workspaceReducer(deleted, { type: 'optionsSaved', search: search() }), deleted);
});

test('canonical options recovery installs a newly completed proposal only for the displayed query and revision', () => {
  let state = workspaceReducer(emptyWorkspace(), { type: 'loaded', searches: [search()] });
  const proposal = { proposalId: 'p', searchId: 's', expectedRevision: 1, query: 'My submitted refinement', title: 'Library', requirements: [], warnings: [] };
  state = workspaceReducer(state, { type: 'query', value: proposal.query });
  const canonical = { ...search(), proposal };
  assert.equal(currentProposal(workspaceReducer(state, { type: 'optionsSaved', search: canonical })), proposal);
  const newer = workspaceReducer(state, { type: 'query', value: 'My newer unsent text  ' });
  const updated = workspaceReducer(newer, { type: 'optionsSaved', search: canonical });
  assert.equal(currentProposal(updated), null);
  assert.equal(queryText(updated), 'My newer unsent text  ');
  assert.equal(currentProposal(workspaceReducer(state, { type: 'optionsSaved', search: { ...canonical, proposal: { ...proposal, expectedRevision: 2 } } })), null);
  assert.equal(currentProposal(workspaceReducer(state, { type: 'optionsSaved', search: { ...canonical, proposal: { ...proposal, searchId: 'other' } } })), null);
});

test("the unsaved search is one tab that survives switching, keeps its draft and becomes the saved search on submit", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b")] });
  assert.equal(hasUnsavedTab(state), false);
  state = workspaceReducer(state, { type: "new" });
  assert.equal(hasUnsavedTab(state), true);
  assert.equal(state.selectedId, null);
  state = workspaceReducer(state, { type: "query", value: "  Museum jobs  " });
  state = workspaceReducer(state, { type: "select", id: "a" });
  assert.equal(hasUnsavedTab(state), true);
  assert.equal(queryText(state), "Library jobs");
  state = workspaceReducer(state, { type: "new" });
  assert.equal(state.selectedId, null);
  assert.equal(queryText(state), "  Museum jobs  ");
  assert.deepEqual(Object.keys(state.drafts), ["new"]);
  state = workspaceReducer(state, { type: "submitted", search: { ...search("c", 0, "Museum jobs"), status: "pending" }, previousId: null });
  assert.equal(hasUnsavedTab(state), false);
  assert.equal(state.selectedId, "c");
  assert.deepEqual(state.searches.map(item => item.id), ["a", "b", "c"]);
  assert.equal(queryText(state), "  Museum jobs  ");
});
test("discarding the unsaved tab drops only its draft and selects the last saved search", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b")] });
  state = workspaceReducer(state, { type: "query", value: "Edited a" });
  state = workspaceReducer(state, { type: "new" });
  state = workspaceReducer(state, { type: "query", value: "Unsent" });
  const discarded = workspaceReducer(state, { type: "discardNew" });
  assert.equal(hasUnsavedTab(discarded), false);
  assert.equal(discarded.selectedId, "b");
  assert.deepEqual(discarded.drafts, { a: "Edited a" });
  assert.deepEqual(savedWorkspace(discarded), { activeSearchId: "b", drafts: { a: "Edited a" } });
  const away = workspaceReducer(workspaceReducer(state, { type: "select", id: "a" }), { type: "discardNew" });
  assert.equal(away.selectedId, "a");
  assert.equal(hasUnsavedTab(away), false);
  assert.equal(queryText(away), "Edited a");
  assert.equal(workspaceReducer(discarded, { type: "discardNew" }), discarded);
});
test("the first search has no tab list, so no unsaved tab", () => {
  const state = workspaceReducer(emptyWorkspace(), { type: "query", value: "First search" });
  assert.equal(hasUnsavedTab(state), false);
  assert.equal(workspaceReducer(state, { type: "discardNew" }), state);
});
test("deleting the selected search selects the neighbouring tab", () => {
  const loaded = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b"), search("c"), { ...search("d"), status: "pending" }] });
  const at = (id: string) => workspaceReducer(loaded, { type: "select", id });
  assert.equal(workspaceReducer(at("b"), { type: "deleted", id: "b" }).selectedId, "c");
  assert.equal(workspaceReducer(at("c"), { type: "deleted", id: "c" }).selectedId, "d");
  assert.equal(workspaceReducer(at("d"), { type: "deleted", id: "d" }).selectedId, "c");
  assert.equal(workspaceReducer(at("b"), { type: "deleted", id: "c" }).selectedId, "b");
  let unsaved = workspaceReducer(workspaceReducer(loaded, { type: "new" }), { type: "query", value: "Unsent" });
  unsaved = workspaceReducer(unsaved, { type: "select", id: "d" });
  const toUnsaved = workspaceReducer(unsaved, { type: "deleted", id: "d" });
  assert.equal(toUnsaved.selectedId, null);
  assert.equal(queryText(toUnsaved), "Unsent");
  const only = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a")] });
  assert.equal(workspaceReducer(only, { type: "deleted", id: "a" }).selectedId, null);
});
test("unsaved edits are the drafts that differ from the stored copy, and a workspace can open with them", () => {
  const stored = { activeSearchId: "one", drafts: { one: "Library jobs", two: "Museum jobs" } };
  assert.equal(unsavedEdits(stored, { ...stored, drafts: { ...stored.drafts, new: "" } }), null);
  assert.equal(unsavedEdits(stored, { activeSearchId: null, drafts: stored.drafts }), null);
  const unsaved = unsavedEdits(stored, { activeSearchId: "one", drafts: { ...stored.drafts, one: "Library jobs by day", new: "Archive jobs" } });
  assert.deepEqual(unsaved, { activeSearchId: "one", drafts: { one: "Library jobs by day", new: "Archive jobs" } });
  const opened = workspaceReducer(emptyWorkspace(unsaved), { type: "restored", searches: [search("one", 1)], saved: stored, preserveLocal: true });
  assert.equal(opened.selectedId, "one");
  assert.equal(queryText(opened), "Library jobs by day");
  assert.equal(opened.drafts.new, "Archive jobs");
});
const question = (id: string, query = "Visa support", expectedRevision = 1) => ({ proposalId: `p-${id}`, searchId: id, expectedRevision, query, title: "Library", requirements: [], warnings: [] });
test("a search that waits for a decision shows its question whenever its tab is opened", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b")] });
  state = workspaceReducer(state, { type: "query", value: " Visa support " });
  state = workspaceReducer(state, { type: "proposal", proposal: question("a") });
  const away = workspaceReducer(state, { type: "select", id: "b" });
  assert.equal(currentProposal(away), null);
  assert.equal(currentProposal(workspaceReducer(away, { type: "select", id: "a" }))?.proposalId, "p-a");
  const removed = workspaceReducer(away, { type: "deleted", id: "b" });
  assert.equal(removed.selectedId, "a"); assert.equal(currentProposal(removed)?.proposalId, "p-a");
  // Changed text no longer has this question.
  const edited = workspaceReducer(state, { type: "query", value: "Visa support in London" });
  assert.equal(currentProposal(workspaceReducer(workspaceReducer(edited, { type: "select", id: "b" }), { type: "select", id: "a" })), null);
  // One that the server stored is read in the same way, for the current revision only.
  const stored = (expectedRevision: number) => workspaceReducer(emptyWorkspace(), { type: "restored", preserveLocal: false,
    searches: [search("a"), { ...search("b"), proposal: question("b", "Visa support", expectedRevision) }], saved: { activeSearchId: "a", drafts: { b: "Visa support" } } });
  assert.equal(currentProposal(workspaceReducer(stored(1), { type: "select", id: "b" }))?.proposalId, "p-b");
  assert.equal(currentProposal(workspaceReducer(stored(0), { type: "select", id: "b" })), null);
  const unsaved = workspaceReducer(stored(1), { type: "new" });
  assert.equal(currentProposal(unsaved), null); assert.equal(currentProposal(workspaceReducer(unsaved, { type: "discardNew" }))?.proposalId, "p-b");
});
test("an edited search keeps its place among the tabs", () => {
  const start = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b"), search("c")] });
  const order = (state: typeof start) => state.searches.map(item => item.id);
  const sent = workspaceReducer(start, { type: "submitted", search: { ...search("a"), draft: { query: "Archive jobs", taskId: "t" } }, previousId: "a" });
  assert.deepEqual(order(sent), ["a", "b", "c"]);
  assert.deepEqual(order(workspaceReducer(sent, { type: "accepted", search: search("a", 2, "Archive jobs"), previousId: "a", submitted: "Archive jobs" })), ["a", "b", "c"]);
});
test("a changed follow ends the running check of its search", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b")] });
  state = workspaceReducer(state, { type: "status", text: "Checking every requirement…", busy: true });
  const changed = { ...search("a", 2), draft: { query: "Archive jobs", taskId: null, status: "interrupted" } } as Search;
  const ended = workspaceReducer(state, { type: "followsChanged", search: changed });
  assert.equal(ended.busy, false); assert.equal(ended.status, ""); assert.equal(ended.searches[0]?.draft?.status, "interrupted");
  const elsewhere = workspaceReducer(state, { type: "followsChanged", search: search("b", 2) });
  assert.equal(elsewhere.busy, true); assert.equal(elsewhere.status, state.status); assert.equal(elsewhere.searches[1]?.revision, 2);
});
test("a submission that is answered after its tab was left is recorded without opening it", () => {
  let state = workspaceReducer(emptyWorkspace(), { type: "loaded", searches: [search("a"), search("b")] });
  state = workspaceReducer(state, { type: "new" });
  state = workspaceReducer(state, { type: "query", value: "Archive jobs" });
  state = workspaceReducer(state, { type: "select", id: "b" });
  state = workspaceReducer(state, { type: "status", text: "Checking the existing search…", busy: true });
  const created = { ...search("c", 0, "Archive jobs"), status: "pending", draft: { query: "Archive jobs", taskId: "t" } };
  const recorded = workspaceReducer(state, { type: "submitted", search: created, previousId: null });
  assert.equal(recorded.selectedId, "b"); assert.equal(recorded.busy, true); assert.equal(recorded.drafts.new, undefined);
  assert.equal(recorded.searches[2]?.draft?.taskId, "t"); assert.equal(recorded.drafts.c, "Archive jobs");
  const finished = workspaceReducer(recorded, { type: "accepted", search: search("c", 1, "Archive jobs"), previousId: "c", submitted: "Archive jobs" });
  assert.equal(finished.selectedId, "b"); assert.equal(finished.status, state.status); assert.equal(finished.busy, true);
  assert.equal(finished.searches[2]?.revision, 1); assert.equal(finished.drafts.c, undefined);
  const asked = workspaceReducer(recorded, { type: "proposal", proposal: question("a") });
  assert.equal(asked.busy, true); assert.equal(currentProposal(asked), null);
});
test("the base of a question after a first read leaves out only the drafts that clash", () => {
  const stored = { activeSearchId: "a", drafts: { a: "Garden jobs", new: "From the laptop", b: "Same" } };
  assert.deepEqual(withoutClashes(stored, { activeSearchId: null, drafts: { new: "From the phone", b: "Same" } }), { activeSearchId: "a", drafts: { a: "Garden jobs", b: "Same" } });
});
