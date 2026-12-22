// Compiler hints are optional; source verification remains authoritative on every page.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeBillingOperation, decodeTask, decodeResults, decodeSearch, decodeSession } from "./decode.ts";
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
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, reason: null, pendingCode: null, codesResumeAt: null, ...authentication },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  for (const codesEnabled of [true, false]) assert.equal(decodeSession(session({ codesEnabled })).authentication.codesEnabled, codesEnabled);
  for (const value of [undefined, null, "true", 1]) assert.throws(() => decodeSession(session({ codesEnabled: value })), /sign-in code availability/);
  const pendingCode = { purpose: "sign_in", email: "r…@example.test", expiresAt: "2026-12-22T09:10:00.000Z" };
  assert.deepEqual(decodeSession(session({ codesEnabled: true, pendingCode })).authentication.pendingCode, pendingCode);
  for (const value of [undefined, {}, { ...pendingCode, purpose: "other" }]) assert.throws(() => decodeSession(session({ codesEnabled: true, pendingCode: value })));
});
test("the welcome-month flag decodes as a boolean and defaults to the standard free week", () => {
  const session = (access: Record<string, unknown>) => ({
    user: { id: "a", email: "reader@example.test" },
    csrfToken: "test-only",
    access: { kind: "free", fullAccess: true, billingEnabled: false, ...access },
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, pendingCode: null, codesResumeAt: null },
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
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, pendingCode: null, codesResumeAt: null },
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
test("whether the free week can be started decodes as a boolean and is absent when the server omits it", () => {
  const session = (access: Record<string, unknown>) => ({
    user: { id: "a", email: "reader@example.test" },
    csrfToken: "test-only",
    access: { kind: "ready", fullAccess: false, billingEnabled: false, ...access },
    capabilities: {},
    authentication: { method: "email_code", loginEnabled: true, codesEnabled: true, reason: null, pendingCode: null, codesResumeAt: null },
    policies: { locale:"en", reviewedLocale:null, fallback:false, reviewed: false, version: null, privacyUrl: null, usageUrl: null },
  });
  assert.equal(decodeSession(session({ canActivateFreePeriod: true })).access.canActivateFreePeriod, true);
  assert.equal(decodeSession(session({ canActivateFreePeriod: false })).access.canActivateFreePeriod, false);
  assert.equal("canActivateFreePeriod" in decodeSession(session({})).access, false);
  for (const value of [null, "true", 1]) assert.throws(() => decodeSession(session({ canActivateFreePeriod: value })), /free period availability/);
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
    kind: "search_intent",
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
