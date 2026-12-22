---
summary: Consume bounded workspace event streams and reconcile accepted results safely.
read_when: Connecting live results, checking stream authorization or verifying reconnect and reader stability.
---

# Live result delivery

The API supplies one same-origin Server-Sent Events (SSE) connection for an open workspace's active search. Accounts use `GET /api/v1/workspace/events?searchId=…&revision=1`; cookie-owned visitors use `GET /api/v1/visitor/workspace/events?searchId=…&revision=1`. Both parameters are required and validated against an owned accepted search. Use the existing host-only session or visitor cookie. The endpoints never accept an owner or access flag. Close and reopen the connection on an active-tab change. Cross-origin `Origin` and Fetch Metadata requests are rejected. The session capability `sse` reports whether the composed transport and policy/deletion gates are available; model outages remain truthful per-search states.

Native `EventSource` cannot set `X-Justup-Locale`, so these two endpoints also accept one optional `locale=en|de|fr|it|es` query parameter with the same request-only precedence. No other query fields are admitted. Duplicate, unsupported or conflicting header/query locale values return 400. An explicit locale still requires its current reviewed policy and asset binding; it never saves a preference or changes the query.

A snapshot uses the same filters, search options, current follows, languages and AI decisions as ordinary result pages. It computes only the active search; inactive tabs start no scans, hidden counts or classification through this stream. It creates no pagination cursors and is not a read of the search. A search without an AI condition reads its first rows by index. An initial or changed AI scan may enqueue the existing bounded, idempotent matching work. Rows still being checked are not results. Accepted rows enter `items` whatever is unchecked above them, and `ai.newerUnchecked` says when newer rows are unchecked ([matching](matching.md#reading-checking-and-retention)).

## Events and reconciliation

The browser opens a stream only when the session advertises `capabilities.sse`, a search revision is accepted and selected, and the document is visible with no open dialog. It uses same-origin fetch streaming with an explicit `Last-Event-ID` header, a 1 MiB frame bound, a 20-second header deadline and a 45-second idle deadline. Closing a dialog or resuming the document reuses the last accepted identity for the same owner, revision and locale. Session quarantine immediately cancels the stream; old chunks cannot cross the authority barrier. HTTP 401, 403, 404 and 409 opening failures also reload current session or search authority instead of treating an unavailable stream as an empty search. Transient failures retry up to eight times, at one to eight seconds, before requiring the explicit check action.

An event has `event: snapshot`, an opaque 43-character `id`, and JSON data:

```json
{
  "schemaVersion": 1,
  "scope": "active_search",
  "searchId": "saved-search",
  "revision": 1,
  "asOf": "2026-11-01T12:00:00.000Z",
  "reason": "initial",
  "basis": "9f2c…",
  "access": "41ab…",
  "newestVisible": "2026-11-01T11:58:00.000Z",
  "searches": [{
    "searchId": "saved-search",
    "revision": 1,
    "items": [],
    "continuation": {"cursor": null, "state": "pending", "retryAfterMs": 3000},
    "ai": {"status": "matching", "newerUnchecked": false},
    "coverage": {"kind": "imported_snapshot", "verifiedAt": "2026-11-01T12:00:00.000Z", "current": true, "stale": false, "changesAt": "2026-11-01T15:00:00.000Z"},
    "hiddenMatches": {"status": "pending", "count": null}
  }]
}
```

Opening snapshots use `initial`, `resumed` or `recovery`; normal subsequent changes use `changed`. Frame order and the current transport scope govern reconciliation; `asOf` is a server timestamp and is not a monotonic sequence across reconnects or clock corrections.

`searches` covers only the explicitly selected search. Its absence says nothing about inactive tabs. `items` contains the newest results, at most 96. `basis` is an opaque value that changes with the import, with a removal on request and with the reader's access; `access` changes with the access alone. `newestVisible` is when the newest posting this reader may see was first observed, whatever the search, or null; it alone causes no event. Reconcile the items by stable posting identity, preserving existing row nodes, reading anchor, selection and focus. An item's first-observed timestamp and ID determine its order. Duplicate events or reconnects do not create duplicate rows or mark existing rows as new arrivals.

A snapshot whose `continuation.state` is `exhausted` is the whole result: the browser removes every other row. Any other snapshot says nothing about rows outside it. The browser asks about those on the first snapshot of each connection and whenever `basis` changes. A deleted or revised active search closes the connection with `search_changed`; reload accepted search state before opening a new revision.

`POST /api/v1/searches/{id}/results/shown`, or the same path under `/visitor`, takes `{"revision":1,"ids":["…"]}` and answers `{"searchId":"…","revision":1,"matching":["…"]}`. It accepts 1 to 200 distinct IDs of 1 to 128 characters and needs the request token like every other `POST`. It writes nothing, starts no AI check and counts against the read limit. With an AI condition a row also needs a stored accepted decision for its current title and company. Closed, withheld, rejected and unknown postings are all just missing from the answer, so it reveals nothing about them. An unknown search returns 404, another revision 409 and out-of-date listings 503.

The answer removes only rows it was asked about. A row that a later snapshot delivers leaves the running question, and a new question replaces the running one. More than 200 rows are asked about in consecutive requests. A failed question removes nothing. The browser repeats it once after five seconds, and the next connection asks again. A question cancelled by a session check is asked again when the session is confirmed. A manual check also asks about the held rows.

No withheld posting identity, URL, title or body enters a snapshot. Fresh exhausted zero, pending classification and paused import or provider states stay distinct. Missing or stale coverage cannot claim that zero matches is authoritative. While coverage has `current:false`, the client marks and announces no row as new, removes earlier marks and shows when the listings were updated instead of the connection status. A row that arrives then counts as seen, so it is not marked later either.

The browser keeps its own pagination cursor and end below the snapshot. It starts again at the first result, skipping rows it holds, when more rows arrived above the held ones than the snapshots covered, when a full snapshot follows an empty list, when `basis` changes after it had reached the end, or when the AI filter finishes or pauses while the reader holds rows below the snapshot. The last case brings matches accepted above the reader and deeper than the snapshot; it happens once each time checking stops, not after each batch. While pages contain rows it holds, it reads 50 rows at a time instead of 12. A stale cursor also restarts pagination without removing rows.

The browser remembers every posting it was given for this search during the visit, and `newestVisible` of the first snapshot. A row is New if it was never seen and was first observed later than that, whether a snapshot or a page brings it. An older row that the AI filter accepts late, that is listed again or that moves up after a withdrawal is not New; an arrival whose check comes late is. A posting that the source found earlier but delivered late is not marked. A row accepted late joins in its place, and screen readers hear that more positions were added. Before the first snapshot nothing is New. After a change of `access` the next snapshot counts as a first one, so postings that full access opens are not New. The memory belongs to the mounted owner, search and revision. Viewed removes the marker. The navigation cue targets already inserted arrivals.

Existing row keys, focus and selection survive reconciliation. The browser captures a visible row before changing results and compensates its offset before paint; editor/header contexts retain their document position. Active pointer/touch gestures and scrolling defer DOM commits until settling while folding every frame and answer in order. Interrupted gestures reset on blur, visibility or authority changes. Reveal admissions are pruned to current rows, so removed identities cannot accumulate. Live arrivals and the first page of a search enter immediately. A row that sorts above a shown one is shown at once; only rows below the last shown one wait for their visible slot and the 450 ms cadence, including reduced motion.

## Reconnect and authorization

Browsers reconnect with `Last-Event-ID`. The server binds remembered identities to the cookie authority, owner, current access, exact locale policy and asset binding, accepted search revisions and import generation. Every reconnect receives a fresh canonical snapshot: `reason` is `initial`, `resumed` for a remembered matching scope, or `recovery` when the identity expired, became stale, belongs elsewhere or was lost on restart. Events are not a durable journal. The fresh snapshot and the question about rows outside it recover missed imports and decisions. A malformed identity receives HTTP 400; an unknown well-formed identity never grants authority or replays another owner's data.

The HTTP boundary reloads the actual session or visitor cookie before each poll and immediately before each result write. Current policy and auth-maintenance gates remain required. A changed locale or exact policy/asset binding closes an existing stream; its old resume identity recovers under the newly admitted context. Access changes force canonical reconciliation; logout, deletion, visitor expiry/handoff, restore-invalidated sessions and unavailable protections stop delivery. An `unavailable` event has `{schemaVersion:1,reason,retryAfterMs:1000}` and closes the connection. `authority_lost` requires dropping private workspace results and reloading session state. `search_changed` (including HTTP 404/409 while reconnecting) invalidates the selected revision and reloads its canonical accepted search. A deleted accepted tab is removed; actual unsent edits to it stay visible in the existing explicit copy/discard recovery flow, with no accepted results or automatic interpretation. Other in-flight searches retain their own state. `dependency_unavailable` pauses delivery without presenting a fabricated zero. `reconnect` requests a fresh connection after the lifetime bound.

## Bounds, shutdown and verification

The process polls once a second and keeps one current snapshot per connected owner, search and revision. It computes a snapshot again when the import, coverage, access, AI availability, the verdicts of the search's condition or a pause of its checks changes, at the retry time of a paused search, and otherwise every 60 seconds, because time alone moves postings past the access and age limits. Other database writes recompute nothing. Other requests run between two streams. Heartbeat comments run every 15 seconds. A connection lasts at most five minutes and an event is at most 1 MiB.

The settings in `config.liveResults` limit how many streams are open at once:

| Setting | Default | Counts |
|---|---|---|
| `maxConnections` | 128 | All streams |
| `maxAiConnections` | 16 | Streams of searches with an AI condition, whose first snapshot after a sweep walks the whole window |
| `maxVisitorConnections` | 96 | Streams of signed-out readers |
| `maxVisitorConnectionsPerNetwork` | 16 | Streams of signed-out readers from one client network |
| `maxVisitorAiConnections` | 8 | Streams of signed-out readers of searches with an AI condition |
| `maxVisitorAiConnectionsPerNetwork` | 4 | The same from one client network |
| `maxConnectionsPerOwner` | 2 | Streams of one account or visitor |

A stream over a limit is refused with 429. The reader then sees the ordinary list with "Check for new positions" and no error. That check replaces the list, so withdrawn positions leave and new ones appear without the New mark, and it tries the stream again. The page also retries by itself without changing the text, eight times within 36 seconds and then once a minute, and turns live when a place is free. These refusals are counted apart from transient failures. Each opening also counts as a page of results ([limits](api.md)); over that limit the same happens.

After a lost line the page reconnects in one second. While connections that did deliver end within 30 seconds, each wait is a second longer than the last, up to eight. A line that breaks at once every time therefore costs about 11 openings in its first minute and 8 in each later one. Without any delivery the page stops after eight retries. Closing a dialog or returning to the tab opens the stream again at once.

Oversize projections fail closed with `dependency_unavailable`. A blocked response queues no additional frame and is destroyed if it has not drained within five seconds. Disconnects release state; resume metadata is limited to 1,024 opaque identities for ten minutes and contains no posting payload. Application shutdown closes services and their timers before closing HTTP and SQLite. No transaction is held for the duration of a connection.

`npm run test:node -- server/live-results.test.mjs` checks incremental localhost HTTP chunks, reconnect identities, current SQLite imports, late accepted decisions, access and revision changes, closure/expiry, visitor protection, bounded connections and slow-reader cleanup. Browser contracts in `tests/browser/live-results.spec.mjs` exercise real incremental local HTTP frames, reconnect headers, reader anchors, node identity, selection, focus, duplicate/revision rejection, questions about shown rows and document/dialog pause. The assembled `tests/browser/assembled-live-results.spec.mjs` journey runs retained browser/Worker bytes through actual local HTTP and SQLite imports, covering visitor arrival/reconnect and account closure, withheld rows and stale-source pause. Its adapter streams chunks with backpressure and disconnect cancellation. See the [assembled test guide](../tests/assembled/README.md).
