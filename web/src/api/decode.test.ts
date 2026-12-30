// Compiler hints are optional; source verification remains authoritative on every page.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeAddressChangeResult, decodeAddressUndoResult, decodeBillingOperation, decodeCompanyPositions, decodeDeleteAccountResult, decodeDeletionCodeResponse, decodeErrorDetails, decodeTask, decodeResults, decodeSearch, decodeSession } from "./decode.ts";
const warning = (prefill: unknown, code = "company_not_found") => ({
  code,
  message: "Company is outside our catalogue.",
  companyRequestPrefill: prefill,
});
const search = (warnings: unknown[]) => ({
  id: "s",
  revision: 1,
  query: "Jobs at a company",
  title: "Company jobs",
  status: "ready",
  warnings,
});
test("the session says whether a sign-in code can be requested", () => {
  const session = (authentication: Record<string, unknown>) => ({
    user: null,
    csrfToken: "test-only",
    access: { kind: "guest", fullAccess: false, billingEnabled: false },
    plusOnSale: false,
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null, ...authentication },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  for (const codesEnabled of [true, false]) assert.equal(decodeSession(session({ codesEnabled })).authentication.codesEnabled, codesEnabled);
  for (const value of [undefined, null, "true", 1]) assert.throws(() => decodeSession(session({ codesEnabled: value })), /sign-in code availability/);
  const personCheck = { siteKey: "1x00000000000000000000AA", action: "sign_in_code", required: true };
  assert.deepEqual(decodeSession(session({ codesEnabled: true, personCheck })).authentication.personCheck, personCheck);
  for (const value of [undefined, {}, { ...personCheck, required: "yes" }]) assert.throws(() => decodeSession(session({ codesEnabled: true, personCheck: value })));
  const pendingCode = { purpose: "sign_in", email: "r…@example.test", expiresAt: "2026-12-22T09:10:00.000Z" };
  assert.deepEqual(decodeSession(session({ codesEnabled: true, pendingCode })).authentication.pendingCode, pendingCode);
  for (const value of [undefined, {}, { ...pendingCode, purpose: "other" }]) assert.throws(() => decodeSession(session({ codesEnabled: true, pendingCode: value })));
});
test("the welcome-month flag decodes as a boolean and defaults to the standard free week", () => {
  const session = (access: Record<string, unknown>) => ({
    user: { id: "a", email: "reader@example.test" },
    csrfToken: "test-only",
    access: { kind: "free", fullAccess: true, billingEnabled: false, ...access },
    plusOnSale: false,
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  assert.equal(decodeSession(session({ legacy: true })).access.legacy, true);
  assert.equal(decodeSession(session({ legacy: false })).access.legacy, false);
  assert.equal(decodeSession(session({})).access.legacy, false);
  for (const value of [null, "true", 1]) assert.throws(() => decodeSession(session({ legacy: value })), /welcome period/);
});
test("an expired account's ending decodes as free_period or paid, and anything else is rejected", () => {
  const session = (access: Record<string, unknown>) => ({
    user: { id: "a", email: "reader@example.test" },
    csrfToken: "test-only",
    access: { kind: "expired", fullAccess: false, billingEnabled: false, ...access },
    plusOnSale: false,
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  assert.equal(decodeSession(session({ ended: "free_period" })).access.ended, "free_period");
  assert.equal(decodeSession(session({ ended: "paid" })).access.ended, "paid");
  assert.equal("ended" in decodeSession(session({})).access, false);
  for (const value of [null, "trial", 1]) assert.throws(() => decodeSession(session({ ended: value })), /access ending/);
  for (const plan of ["weekly", "monthly", null]) assert.equal(decodeSession(session({ plan })).access.plan, plan);
  assert.throws(() => decodeSession(session({ plan: "yearly" })), /plan/);
  assert.equal(decodeSession(session({ billedUntil: null })).access.billedUntil, null);
  assert.equal("billedUntil" in decodeSession(session({})).access, false);
  assert.equal(decodeSession(session({ renewalStopped: true })).access.renewalStopped, true);
  assert.equal("renewalStopped" in decodeSession(session({})).access, false);
  assert.throws(() => decodeSession(session({ renewalStopped: "yes" })), /renewal/);
  assert.equal(decodeSession(session({ cancelling: true })).access.cancelling, true);
  assert.equal("cancelling" in decodeSession(session({})).access, false);
  assert.throws(() => decodeSession(session({ cancelling: 1 })), /cancellation/);
});
test("whether Plus is on sale is required and says nothing about whether a Stripe action can run", () => {
  const session = (plusOnSale: unknown, billing = false) => ({
    user: { id: "a", email: "reader@example.test" },
    csrfToken: "test-only",
    access: { kind: "free", fullAccess: true, billingEnabled: billing, until: null },
    ...(plusOnSale === undefined ? {} : { plusOnSale }),
    capabilities: { billing },
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  for (const [onSale, billing] of [[true, false], [false, true]] as const) {
    const decoded = decodeSession(session(onSale, billing));
    assert.equal(decoded.plusOnSale, onSale); assert.equal(decoded.capabilities.billing, billing); assert.equal(decoded.access.until, null);
  }
  for (const value of [undefined, null, "true", 1]) assert.throws(() => decodeSession(session(value)), /Plus availability/);
});
test("a billing operation decodes its status, and only an HTTPS hosted URL without credentials", () => {
  const operation = (overrides: Record<string, unknown>) => ({ operation: { id: "op-1", kind: "checkout", status: "ready", url: "https://checkout.stripe.com/c/pay/cs_test_1", expiresAt: null, retryAfterMs: null, error: null, ...overrides } });
  assert.deepEqual(decodeBillingOperation(operation({})), { id: "op-1", kind: "checkout", status: "ready", url: "https://checkout.stripe.com/c/pay/cs_test_1", retryAfterMs: null, error: null });
  assert.deepEqual(decodeBillingOperation(operation({ status: "pending", url: null, retryAfterMs: 5000 })), { id: "op-1", kind: "checkout", status: "pending", url: null, retryAfterMs: 5000, error: null });
  assert.deepEqual(decodeBillingOperation(operation({ status: "failed", url: null, error: { code: "processing_unavailable", retryable: true } })).error, { code: "processing_unavailable", retryable: true });
  for (const url of ["http://checkout.stripe.com/x", "javascript:alert(1)", "https://user:pass@checkout.stripe.com/x", "/relative", 7])
    assert.throws(() => decodeBillingOperation(operation({ url })), /hosted page/);
  assert.throws(() => decodeBillingOperation(operation({ status: "done" })), /billing operation status/);
  assert.throws(() => decodeBillingOperation(operation({ kind: "refund" })), /billing operation kind/);
});
test("company-not-found hints survive search and proposal decoding with bounded plain strings", () => {
  const warnings = [
    warning({ input: "  New company  ", scope: " European division " }),
    warning({ input: "x".repeat(200), scope: null }),
  ];
  const accepted = decodeSearch(search(warnings));
  const proposal = decodeTask({
    id: "t",
    kind: "search_intent", updatedAt: "2026-12-06T08:00:00.000Z",
    status: "warning",
    error: null,
    result: {
      proposal: {
        ...search(warnings),
        proposalId: "p",
        searchId: "s",
        expectedRevision: 1,
      },
    },
  }).result;
  assert.ok(proposal && "proposal" in proposal);
  for (const decoded of [accepted, proposal.proposal]) {
    assert.deepEqual(decoded.warnings[0]?.companyRequestPrefill, {
      input: "New company",
      scope: "European division",
    });
    assert.equal(decoded.warnings[1]?.companyRequestPrefill?.input.length, 200);
  }
});
test("malformed or unrelated optional hints leave the ordinary warning usable", () => {
  const malformed = [
    null,
    [],
    "Company",
    {},
    { input: "Company" },
    { input: "", scope: null },
    { input: "   ", scope: null },
    { input: "x".repeat(201), scope: null },
    { input: "Company\nname", scope: null },
    { input: "Company", scope: "" },
    { input: "Company", scope: "x".repeat(201) },
    { input: "Company", scope: "scope\u0085" },
    { input: 2, scope: null },
  ];
  for (const prefill of malformed) {
    const decoded = decodeSearch(search([warning(prefill)]));
    assert.equal(
      decoded.warnings[0]?.message,
      "Company is outside our catalogue.",
    );
    assert.equal(decoded.warnings[0]?.companyRequestPrefill, undefined);
  }
  assert.equal(
    decodeSearch(
      search([warning({ input: "Company", scope: null }, "unrelated")]),
    ).warnings[0]?.companyRequestPrefill,
    undefined,
  );
});
test("result pages retain nullable source verification without changing continuation states", () => {
  const page = {
    searchId: "s",
    revision: 1,
    items: [],
    continuation: { state: "paused", cursor: null, retryAfterMs: 5000 },
    ai: { status: "dependency_unavailable" },
    coverage: {
      state: "import_unavailable",
      description: "Listings are out of date. Results return with the next update.",
      stale: true,
      verifiedAt: null,
    },
  };
  assert.deepEqual(decodeResults(page).coverage, page.coverage);
  assert.equal(decodeResults(page).continuation.state, "paused");
  assert.equal(
    decodeResults({
      ...page,
      coverage: undefined,
      continuation: { ...page.continuation, state: "exhausted" },
    }).coverage,
    undefined,
  );
});

test('a position that cannot be read is left out and reported, and the others stay', t => {
  const logged = t.mock.method(console, 'error', () => {});
  const position = (id: string, patch = {}) => ({ id, title: 'Role', company: { id: 'c', name: 'Company' }, sourceUrl: `https://example.test/${id}`, firstObserved: '2026-11-01T12:00:00Z',
    locations: [{ name: null, workplace: 'remote' }], employmentTypes: [], salary: null, ...patch });
  const items = [position('a'), position('b', { salary: { min: 2, max: 1, currency: 'USD', period: 'year' } }), position('c', { title: null }), null, position('d')];
  const page = decodeResults({ searchId: 's', revision: 1, items, continuation: { state: 'exhausted', cursor: null } });
  assert.deepEqual(page.items.map(item => item.id), ['a', 'd']);
  assert.deepEqual(page.items[0]?.locations, [{ name: null, workplace: 'remote' }]);
  const company = { items, continuation: { state: 'exhausted', cursor: null } };
  assert.deepEqual(decodeCompanyPositions(company, 'c').items.map(item => item.id), ['a', 'd']);
  assert.deepEqual(logged.mock.calls.map(call => call.arguments.slice(1, 3).map(String).join(': ').split('. ')[0]).slice(0, 3),
    ['b: The service returned an invalid salary bounds', 'c: The service returned an invalid position title', 'undefined: The service returned an invalid position']);
  assert.equal(logged.mock.callCount(), 6);
  assert.throws(() => decodeCompanyPositions(company, 'other'), /scope/);
  // Nothing readable is a failure, not an empty page.
  const unread = [position('b', { title: null }), null], end = { state: 'exhausted', cursor: null };
  assert.throws(() => decodeResults({ searchId: 's', revision: 1, items: unread, continuation: end }), /position title/);
  assert.throws(() => decodeCompanyPositions({ items: unread, continuation: end }, 'c'), /position title/);
  assert.deepEqual(decodeResults({ searchId: 's', revision: 1, items: [], continuation: end }).items, []);
  assert.deepEqual(decodeCompanyPositions({ items: [], continuation: end }, 'c').items, []);
  assert.throws(() => decodeResults({ searchId: 's', revision: 1, items: {}, continuation: { state: 'exhausted', cursor: null } }), /position list/);
});

test('policy metadata preserves exact locale approval and rejects inconsistent declarations', async () => {
  const { decodePolicies } = await import('./decode.ts');
  const policy = {locale:'de',reviewedLocale:'en',fallback:true,reviewed:true,version:'synthetic-v1',privacyUrl:'https://example.test/privacy.html',usageUrl:'https://example.test/usage.html'};
  assert.deepEqual(decodePolicies(policy), policy);
  const unreviewed = {...policy,reviewed:false,reviewedLocale:null,fallback:false};
  assert.deepEqual(decodePolicies(unreviewed), unreviewed);
  for (const patch of [{locale:'esp'},{locale:undefined},{reviewedLocale:null},{reviewedLocale:'xx'},{fallback:false},{fallback:'true'},{version:''},{privacyUrl:null},{reviewed:false}]) {
    assert.throws(() => decodePolicies({...policy,...patch}), /policy|privacy/);
  }
});

test('structured posting locations and ambiguous-place warnings decode cleanly and reject invalid country codes', () => {
  const zurich = { id: '2657896', name: 'Zurich', names: { de: 'Zürich', it: 'Zurigo', es: 'Zúrich', pt: 'Zurique' }, region: null, country: null, countryCode: 'CH', workplace: 'hybrid' };
  const portland = { id: '5746545', name: 'Portland', names: {}, region: 'Oregon', country: null, countryCode: 'US', workplace: 'onsite' };
  const pristina = { id: '786714', name: 'Pristina', names: { it: 'Priština', es: 'Priština' }, region: null, country: 'Kosovo', countryCode: null, workplace: 'onsite' };
  const page = decodeResults({
    searchId: 's', revision: 1,
    items: [{
      id: 'job-1', title: 'Engineer', company: { id: 'c', name: 'Company' },
      sourceUrl: 'https://example.test/job-1', firstObserved: '2026-11-01T12:00:00Z',
      locations: [zurich, portland, pristina], employmentTypes: ['full_time'], salary: null, skills: [],
    }],
    continuation: { state: 'exhausted', cursor: null },
  });
  assert.deepEqual(page.items[0]?.locations, [
    { id: '2657896', name: 'Zurich', names: { de: 'Zürich', it: 'Zurigo', es: 'Zúrich' }, region: null, country: null, countryCode: 'CH', workplace: 'hybrid' },
    { id: '5746545', name: 'Portland', names: {}, region: 'Oregon', country: null, countryCode: 'US', workplace: 'onsite' },
    { id: '786714', name: 'Pristina', names: { it: 'Priština', es: 'Priština' }, region: null, country: 'Kosovo', countryCode: null, workplace: 'onsite' },
  ]);
  assert.throws(() => decodeResults({
    searchId: 's', revision: 1,
    items: [{
      id: 'job-bad', title: 'Engineer', company: { id: 'c', name: 'Company' },
      sourceUrl: 'https://example.test/job-bad', firstObserved: '2026-11-01T12:00:00Z',
      locations: [{ id: '1', name: 'Nowhere', names: {}, region: null, country: null, countryCode: 'ZZ', workplace: 'onsite' }],
      employmentTypes: [], salary: null, skills: [],
    }],
    continuation: { state: 'exhausted', cursor: null },
  }), /country code/);

  const ambiguous = {
    code: 'ambiguous_place',
    message: '"Quebec" can mean several places, and all of these are searched: Quebec (region), Canada; Québec, Canada. Add a country or a region to choose one.',
    input: 'Quebec',
    places: [
      { id: '6115047', name: 'Quebec (region)', names: { de: 'Quebec (Region)', fr: 'Québec (région)', it: 'Quebec (regione)', es: 'Quebec (región)' }, region: null, country: null, countryCode: 'CA' },
      { id: '6325494', name: 'Québec', names: { de: 'Quebec', es: 'Quebec' }, region: null, country: null, countryCode: 'CA' },
    ],
    total: 2,
  };
  const decoded = decodeSearch({ ...search([ambiguous]), places: ambiguous.places });
  assert.deepEqual(decoded.places, ambiguous.places);
  assert.deepEqual(decoded.warnings[0]?.places, ambiguous.places);
  assert.equal(decoded.warnings[0]?.input, 'Quebec');
  assert.equal(decoded.warnings[0]?.total, 2);

  // Malformed ambiguous_place metadata leaves the warning message usable.
  const broken = decodeSearch(search([{ code: 'ambiguous_place', message: 'Fallback.', input: 'Quebec', places: [{ name: 'Bad', countryCode: 'ZZ' }], total: 2 }]));
  assert.equal(broken.warnings[0]?.message, 'Fallback.');
  assert.equal(broken.warnings[0]?.places, undefined);
});

test('session addressChange, pendingCode variants, error details and address-change payloads decode strictly', () => {
  const baseSession = (overrides: Record<string, unknown> = {}) => ({
    user: { id: 'a', email: 'new@example.test' },
    csrfToken: 'test-only',
    access: { kind: 'free', fullAccess: true, billingEnabled: false },
    plusOnSale: false,
    capabilities: {},
    authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale: 'en', reviewedLocale: null, fallback: false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
    ...overrides,
  });

  const change = { changedAt: '2026-12-10T12:00:00.000Z', undoUntil: '2026-12-24T12:00:00.000Z' };
  assert.equal(decodeSession(baseSession()).addressChange, null);
  assert.deepEqual(decodeSession(baseSession({ addressChange: change })).addressChange, change);
  assert.throws(() => decodeSession(baseSession({ addressChange: { changedAt: change.undoUntil, undoUntil: change.changedAt } })), /address change/);
  assert.throws(() => decodeSession(baseSession({ addressChange: 'bad' })), /address change/);

  const changeCode = { purpose: 'change_address', email: 'n…@example.test', expiresAt: '2026-12-10T12:10:00.000Z' };
  assert.deepEqual(decodeSession(baseSession({ authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: changeCode, codesResumeAt: null } })).authentication.pendingCode, changeCode);
  const prevDeleteCode = { purpose: 'delete_account', email: null, target: 'previous', expiresAt: '2026-12-10T12:10:00.000Z' };
  assert.deepEqual(decodeSession(baseSession({ authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: prevDeleteCode, codesResumeAt: null } })).authentication.pendingCode, prevDeleteCode);
  assert.throws(() => decodeSession(baseSession({ authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: { purpose: 'delete_account', email: null, expiresAt: '2026-12-10T12:10:00.000Z' }, codesResumeAt: null } })), /code address/);
  assert.throws(() => decodeSession(baseSession({ authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: { purpose: 'sign_in', email: null, target: 'previous', expiresAt: '2026-12-10T12:10:00.000Z' }, codesResumeAt: null } })), /code target/);

  assert.deepEqual(decodeErrorDetails('address_changed', { changedAt: change.changedAt, undoUntil: change.undoUntil, closedAt: null }), { ...change, closedAt: null });
  assert.deepEqual(decodeErrorDetails('address_changed', { changedAt: change.changedAt, undoUntil: change.undoUntil, closedAt: '2026-12-12T12:00:00.000Z' }), { ...change, closedAt: '2026-12-12T12:00:00.000Z' });
  assert.equal(decodeErrorDetails('address_changed', { changedAt: 'bad' }), undefined);
  assert.deepEqual(decodeErrorDetails('account_closed', { closedAt: '2026-12-12T12:00:00.000Z', deleteAt: change.undoUntil }), { closedAt: '2026-12-12T12:00:00.000Z', deleteAt: change.undoUntil });
  assert.equal(decodeErrorDetails('other', { closedAt: '2026-12-12T12:00:00.000Z', deleteAt: change.undoUntil }), undefined);

  const changed = decodeAddressChangeResult({ ...baseSession({ addressChange: change }), hasStripeCustomer: true });
  assert.equal(changed.hasStripeCustomer, true);
  assert.deepEqual(changed.session.addressChange, change);
  assert.throws(() => decodeAddressChangeResult({ ...baseSession(), hasStripeCustomer: 'yes' }), /billing customer/);

  const undone = decodeAddressUndoResult({ ...baseSession(), undone: true, wasClosed: true });
  assert.equal(undone.undone, true);
  assert.equal(undone.wasClosed, true);
  assert.throws(() => decodeAddressUndoResult({ ...baseSession(), undone: false, wasClosed: false }), /address undo/);

  assert.deepEqual(decodeDeletionCodeResponse({ requested: true, target: 'previous' }), { requested: true, target: 'previous' });
  assert.deepEqual(decodeDeletionCodeResponse({ requested: true, target: 'current' }), { requested: true, target: 'current' });
  assert.deepEqual(decodeDeletionCodeResponse({ requested: true }), { requested: true, target: null });
  assert.throws(() => decodeDeletionCodeResponse({ requested: true, target: 'other' }), /deletion code target/);

  assert.deepEqual(decodeDeleteAccountResult({ deleted: true }), { closed: false });
  assert.deepEqual(decodeDeleteAccountResult({ deleted: false, closed: true, closedAt: '2026-12-12T12:00:00.000Z', deleteAt: change.undoUntil }), { closed: true, closedAt: '2026-12-12T12:00:00.000Z', deleteAt: change.undoUntil });
  assert.throws(() => decodeDeleteAccountResult({ closed: true }), /timestamp/);
});
