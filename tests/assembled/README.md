---
summary: Run the built browser app and Worker against the real API, auth, SQLite and deterministic queue work.
read_when: Verifying live results, company sources, visitor bootstrap, lost responses, handoff or locale propagation across the assembled boundary.
---

# Assembled browser runtime

The assembled browser suite loads the checked-out `server/` source and composes it with the built frontend. It never substitutes an older backend or skips an incompatible source; an explicitly archived API (below) is only for component comparison.

Run every assembled journey with `npm run test:assembled` after building. CI does this for server changes. Run one journey with:

```sh
JUSTUP_TEST_PORT=4202 JUSTUP_PUBLIC_TEST_PORT=4203 JUSTUP_ASSEMBLED_TEST_PORT=4204 \
 npm run test:browser -- tests/browser/assembled-visitor-bootstrap.spec.mjs
```

For a separate component comparison, explicitly select an immutable API input:

```sh
JUSTUP_ASSEMBLED_API_REF=<commit> \
JUSTUP_TEST_PORT=4202 JUSTUP_PUBLIC_TEST_PORT=4203 JUSTUP_ASSEMBLED_TEST_PORT=4204 \
npm run test:browser -- tests/browser/assembled-visitor-bootstrap.spec.mjs
```

A local run uses one Playwright worker, and CI uses two. Each worker serves the app on its own port, counted up from `JUSTUP_ASSEMBLED_TEST_PORT` (4204 by default), so `--workers=2` also needs the next port free.

Run `npm run build` first under Node 24.24.0. An explicit ref is archived from local Git objects into a temporary directory; no fetch, credential loading or backend edit occurs. Without that variable, tests use the current source. The selected source must provide `server/model-fake.mjs`, which the runtime loads for its interpreter; earlier commits do not. Git, tar and OpenSSL must be available. Temporary TLS material, a local synthetic account, and SQLite files are isolated and removed afterward.

The local HTTPS adapter supplies a synthetic Workers ingress binding and simulated incoming Cloudflare client address. The same synthetic secret is configured on the real API; no production credential or browser-supplied forwarding address is used.

These journeys do not intercept or fabricate API responses. They run the built frontend and Worker over local HTTPS, the real HTTP API, authentication, cookie/CSRF rules, SQLite and fixed feature composition. A deterministic local interpreter answers through the candidate's real model client and spend ledger for real leased tasks, wrapped in its model-execution and journey hooks. Transport fault injection drops or holds actual committed HTTP responses. Multiple queued holds select matching replies in arrival order and expose a completion signal after their transport attempt, including canceled reads. It does not replace their bodies or bypass authorization.

The HTTPS adapter forwards SSE response chunks immediately and honors response backpressure. A closed browser connection cancels the response reader and propagates cancellation to the API. Other responses retain buffered delivery and the existing committed-JSON loss/hold behavior. The narrow `liveConnections()` and `dropLiveConnections()` test controls count or disconnect those real stream sockets; event identities recorded on reconnect come from actual `Last-Event-ID` request headers. They cannot fabricate event payloads.

`assembled-live-results.spec.mjs` imports synthetic rows through the actual store and verifies visitor arrivals, opaque-identity reconnect, one New cohort, unchanged row/link nodes, focus, selection and reading offset. Its account journey checks closed-row removal, withheld-arrival exclusion and stale-import pause without an authoritative zero claim. Both run the real HTTP/API/SQLite composition with one injected business clock and assert that live delivery does not submit another interpretation. These local contracts do not establish deployed emission, route latency or release acceptance.

Run the live-result journey against compatible built or retained frontend/Worker bytes with:

```sh
JUSTUP_TEST_PORT=4202 JUSTUP_PUBLIC_TEST_PORT=4203 JUSTUP_ASSEMBLED_TEST_PORT=4204 \
 npm run test:browser -- tests/browser/assembled-live-results.spec.mjs
```

`assembled-company-sources.spec.mjs` publishes a frozen synthetic v2 coverage snapshot through the real Wire service and SQLite, then checks approved links and missing check dates in public HTML and client navigation. Deleting that published evidence removes the source list while preserving company identity. It does not intercept API responses or qualify real source coverage.

Local synthetic admission configuration enables the test languages and binds the built draft notice bytes. This proves the application boundary with deterministic model output; it does not qualify a provider's language quality, matching quality, latency or cost. The Wire and import schemas remain version 1; the application database contract is version 2.

The company-sample journey imports structured rows through the actual store and
checks public HTML, hydration and client navigation against the same HTTP report.
Its optional injected business clock defaults to `Date.now`; API, initial import
and synthetic runner heartbeat use that clock. Advancing it and refreshing the
synthetic heartbeat proves that stale source evidence removes numerical samples
without inventing zeros or replacing company identity.

`assembled-runtime-cleanup.spec.mjs` keeps a raw pre-TLS socket, a real stream
and a held committed HTTP reply open during shutdown. The shared adapter stops
accepting first, aborts requests, releases held replies and destroys all accepted
transport sockets, including sockets that never reached HTTP. It drains the
in-flight deterministic queue task before closing services and SQLite. Repeated
close calls share the same cleanup; startup failures use that cleanup too. This
is test isolation, not a production shutdown or deployment contract.

`assembled-visitor-search.spec.mjs` uses optional synthetic interpreter/classifier
callbacks in this same runtime to verify invalid refinement, retained accepted
criteria, the exact 48-hour boundary, limited-account handoff/logout and residual
hidden-count completion after visible exhaustion. Shutdown cancels an in-flight callback and its task before draining the queue,
including a callback that never resolves. The callbacks produce model
output only: routes, leases, validation, result projection and ownership remain
real. A zero lower bound from insufficient evidence stays distinct from exact
zero, and restricted posting identities never enter the browser result JSON.

`assembled-reading-state.spec.mjs` owns retained-browser follow/viewed/filter journeys through current production routes and real SQLite. It covers native employer navigation and stable viewed rows, catalogue/report follow actions, canonical revision invalidation with exact unsent text, independent new-session persistence, lost acknowledgements without repeated writes, and a held prior-owner reply across sign-out/account switch. Both competing signed-out session replies are held before delivery and released in both orders; ordinary and failed next-account credentials need neither a reload nor credential replay. Held first-contact and live-visitor session reads prove actual fetch cancellation on account invalidation and unchanged shared cookies when its response is released after logout or the next login. Unchanged CSRF and unallocated-hint reads emit no replacement cookies; live-visitor reads retain fixed-deadline cookie repair after lost allocation replies. These checks cover the application’s cancellation/ownership contract; arbitrary external clients delivering an issuing response across later transitions need a canonical session read and are not a universal out-of-order cookie protocol. Synthetic accounts and catalogue evidence remain local; deployed cross-device and complete-deletion proof is still required for release.

The reading-state suite also checks stale same-choice follow acknowledgements, real known-company acceptance/automatic-follow freshness and preserved explicit unfollow, plus held keyboard actions with long French/Italian/Spanish labels. Its opt-in `knownCompanyRequests` heartbeat enables only the tested known-catalogue request path, which needs no resolver/provider call; it does not supply a synthetic research result.
