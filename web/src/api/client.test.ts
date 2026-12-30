import test from "node:test";
import assert from "node:assert/strict";
import { ApiClient, ApiError, errorText } from "./client.ts";
import { decodeSession, decodeTask, decodeJob } from "./decode.ts";
import type { Session } from "./types.ts";
import { pollTask, SEARCH_CHECK, taskOver } from "./tasks.ts";
const session = () =>
  decodeSession({
    user: null,
    csrfToken: "test-only",
    access: { kind: "guest", fullAccess: false, billingEnabled: false },
    plusOnSale: true,
    capabilities: { search: true },
    authentication: {
      method: "email_code",
      loginEnabled: false,
      codesEnabled: false,
      reason: "policy_unavailable",
      personCheck: null, pendingCode: null, codesResumeAt: null,
    },
    policies: {
      locale: "en", reviewedLocale: null, fallback: false,
      reviewed: false,
      version: null,
      privacyUrl: null,
      usageUrl: null,
    },
  });
test("an unreadable answer and a request refused as invalid are reported with the commit that sent them, other refusals are not", async () => {
  const commit = "b".repeat(40), headers = { "X-Justup-Release": commit }, reports: string[] = [];
  const release = { answered: () => {}, read: (request: string) => { reports.push(`read ${request}`); }, unreadable: (value: string | null, request: string) => { reports.push(`${value} ${request}`); } };
  const refusal = (code: string, status: number) => new Response(JSON.stringify({ error: { code } }), { status, headers });
  const answers = [new Response("{}", { headers }), new Response("<html>", { headers }), refusal("invalid_input", 400), refusal("not_found", 404), refusal("email_invalid", 400)];
  const client = new ApiClient({ release, fetch: (async () => answers.shift()!) as typeof fetch });
  for (let i = 0; i < 5; i++) await assert.rejects(client.getSession());
  assert.deepEqual(reports, Array(3).fill(`${commit} GET /session`));
  const stream = new ApiClient({ release, fetch: (async () => new Response("event: snapshot\nid: x\ndata: {}\n\n", { headers: { ...headers, "Content-Type": "text/event-stream" } })) as typeof fetch });
  reports.length = 0;
  await assert.rejects(stream.streamResults("account", "s", 1, "en", null, new AbortController().signal, () => { throw new Error("unknown event"); }));
  assert.equal(reports.length, 1); assert.match(reports[0]!, new RegExp(`^${commit} GET /[^?]+$`));
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test('ownership suspension blocks new private work and discards delayed successful and denied replies', async () => {
  for (const status of [200, 401]) {
    let finish!: (value: Response) => void, calls = 0, expired = 0;
    const client = new ApiClient({ onSessionExpired: () => expired++, fetch: async () => { calls++; return new Promise<Response>(resolve => { finish = resolve; }); } });
    client.setSession(session());
    const old = client.request('/preferences', value => value);
    client.suspendSession();
    await assert.rejects(client.request('/preferences', value => value), { name: 'AbortError' });
    await assert.rejects(client.logout(), { name: 'AbortError' });
    assert.equal(calls, 1);
    client.setSession({ ...session(), user: { id: 'new', email: 'new-reader@example.test' } });
    finish(json(status === 200 ? { old: true } : { error: { code: 'unauthenticated' } }, status));
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(expired, 0);
  }
});

test('only a confirmed same owner resumes retained workspace listeners', async () => {
  const client = new ApiClient(); let resumed = 0;
  client.onSessionResumed(() => resumed++);
  client.setSession(session()); client.suspendSession(); client.setSession(session());
  await Promise.resolve(); assert.equal(resumed, 1);
  client.suspendSession(); client.setSession({ ...session(), csrfToken: 'renewed' });
  await Promise.resolve(); assert.equal(resumed, 2);
  client.suspendSession(); client.setSession({ ...session(), csrfToken: 'other' }, false);
  await Promise.resolve(); assert.equal(resumed, 2);
  client.suspendSession(); client.setSession({ ...session(), user: { id: 'new', email: 'new@example.test' } });
  await Promise.resolve(); assert.equal(resumed, 2);
  client.suspendSession(); await Promise.resolve(); assert.equal(resumed, 2);
});

test('authentication invalidation signals are emitted only after acknowledged successful changes', async () => {
  let signals = 0, status = 400;
  const client = new ApiClient({ onAuthenticationChanged: () => signals++, fetch: async () => json(status === 200 ? {} : { error: { code: 'code_invalid' } }, status) });
  client.setSession(session());
  await assert.rejects(client.signIn('00000000'));
  await assert.rejects(client.deleteAccount('00000000')); assert.equal(signals, 0);
  status = 200;
  await client.requestSignInCode({ email: 'reader@example.test', acceptance: { usageVersion: 'synthetic-v1', locale: 'en', adultAndCapable: true } });
  await client.requestDeletionCode(); assert.equal(signals, 0);
  await client.signIn('12345678'); await client.logout(); await client.deleteAccount('12345678');
  assert.equal(signals, 3);
});

test('a code request carries the address and acceptance; confirming carries the code only', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const client = new ApiClient({ fetch: async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return json({});
  } });
  client.setSession(session());
  for (const locale of ['en', 'de', 'fr', 'it', 'es'] as const) {
    const acceptance = { usageVersion: 'synthetic-v2', locale, adultAndCapable: true } as const;
    const body = { email: 'reader@example.test', acceptance };
    await client.requestSignInCode(body);
    assert.deepEqual(calls.at(-1), { url: '/api/v1/auth/code', body });
    await client.signIn('12345678');
    assert.deepEqual(calls.at(-1), { url: '/api/v1/auth/session', body: { code: '12345678' } });
  }
});

test('a sign-in tells whether the server created the account', async () => {
  for (const status of [200, 201]) {
    const client = new ApiClient({ fetch: async () => json({}, status) });
    client.setSession(session());
    assert.equal(await client.signIn('12345678'), status === 201);
  }
});

test('a hidden page makes no task request and uses up no patience; after a minute a pending task is read every ten seconds', async (t) => {
  const page = Object.assign(new EventTarget(), { hidden: true });
  (globalThis as { document?: unknown }).document = page;
  t.after(() => { delete (globalThis as { document?: unknown }).document; });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const times: number[] = [];
  let hideAt = 3;
  const client = new ApiClient({ fetch: async () => {
    times.push(Date.now());
    if (times.length === hideAt) page.hidden = true;
    return json({ id: 'slow-task', kind: 'search_intent', updatedAt: '2026-12-06T08:00:00.000Z', status: times.length < 20 ? 'pending' : 'failed', result: null,
      error: times.length < 20 ? null : { code: 'task_failed', message: 'This task could not finish.', retryable: false } });
  } });
  client.setSession(session());
  const searching = pollTask(client, 'slow-task', new AbortController().signal, 'account', SEARCH_CHECK);
  const failed = assert.rejects(searching, { code: 'task_failed' });
  await settle(); assert.equal(times.length, 0);
  page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
  for (let i = 0; i < 10 && times.length < 3; i++) { await settle(); t.mock.timers.tick(1_000); }
  for (let i = 0; i < 100; i++) { await settle(); t.mock.timers.tick(10_000); }
  assert.equal(times.length, 3, 'no request while hidden');
  page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
  for (let i = 0; i < 40 && times.length < 20; i++) { await settle(); t.mock.timers.tick(10_000); }
  await failed;
  assert.equal(times.length, 20, 'the hidden quarter hour did not end a ten-minute patience');
  assert.equal(times.at(-1)! - times.at(-2)!, 10_000);
  times.length = 0; hideAt = 0;
  const lookup = pollTask(client, 'slow-task', new AbortController().signal);
  const late = assert.rejects(lookup, { status: 408, code: 'task_pending' });
  for (let i = 0; i < 40; i++) { await settle(); t.mock.timers.tick(10_000); }
  await late;
});
test('suspension cancels a recorded task poll while it is between GET requests', async () => {
  let reads = 0;
  const client = new ApiClient({ fetch: async () => {
    reads++;
    return json({ id: 'existing-task', kind: 'search_intent', updatedAt: '2026-12-06T08:00:00.000Z', status: 'pending', result: null, error: null });
  } });
  client.setSession(session());
  const controller = new AbortController();
  client.onSessionSuspended(() => controller.abort());
  const polling = pollTask(client, 'existing-task', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  client.suspendSession();
  await assert.rejects(polling, { name: 'AbortError' });
  assert.equal(reads, 1);
});
test("bodyless mutations retain same-origin credentials, JSON and CSRF without storing a session", async () => {
  let calls = 0;
  const client = new ApiClient({
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, "/api/v1/session/logout");
      assert.equal(init?.credentials, "same-origin");
      assert.equal(init?.body, "{}");
      assert.equal(new Headers(init?.headers).get("X-CSRF-Token"), "test-only");
      return json({});
    },
  });
  client.setSession(session());
  await client.logout();
  assert.equal(calls, 1);
  client.setSession(null);
  await assert.rejects(
    client.logout(),
    (error) => error instanceof ApiError && error.code === "csrf_unavailable",
  );
  assert.equal(calls, 1);
});
test("a wrong code remains local while expired authorization clears the session", async () => {
  let expired = 0,
    code = "code_invalid";
  const client = new ApiClient({
    onSessionExpired: () => expired++,
    fetch: async () => json({ error: { code, message: "Not allowed." } }, 401),
  });
  client.setSession(session());
  await assert.rejects(client.deleteAccount("00000000"));
  assert.equal(expired, 0);
  code = "unauthenticated";
  await assert.rejects(client.deleteAccount("00000000"));
  assert.equal(expired, 1);
  // The caller of a session read decides what its refusal means; it is not a second expiry.
  client.setSession(session());
  await assert.rejects(client.getSession());
  assert.equal(expired, 1);
});
test("logging out of a session that is already over succeeds and is not an expiry", async () => {
  let expired = 0, changes = 0, status = 401;
  const client = new ApiClient({
    onSessionExpired: () => expired++,
    onAuthenticationChanged: () => changes++,
    fetch: async () => json({ error: { code: "unauthenticated", message: "Sign in to continue." } }, status),
  });
  client.setSession(session());
  await client.logout();
  assert.deepEqual([expired, changes], [0, 1]);
  status = 503;
  await assert.rejects(client.logout());
  assert.deepEqual([expired, changes], [0, 1]);
});
test("signing out other devices keeps this session, and is an expiry when this one has ended", async () => {
  let expired = 0, changes = 0, status = 200, othersLoggedOut: unknown = true;
  const client = new ApiClient({
    onSessionExpired: () => expired++,
    onAuthenticationChanged: () => changes++,
    fetch: async (url) => {
      assert.equal(url, "/api/v1/session/logout-others");
      return json(status === 200 ? { othersLoggedOut } : { error: { code: "unauthenticated", message: "Sign in to continue." } }, status);
    },
  });
  client.setSession(session());
  assert.equal(await client.logoutOthers(), true);
  othersLoggedOut = false;
  assert.equal(await client.logoutOthers(), false);
  othersLoggedOut = undefined;
  await assert.rejects(client.logoutOthers());
  assert.deepEqual([expired, changes], [0, 0]);
  status = 401;
  await assert.rejects(client.logoutOthers());
  assert.deepEqual([expired, changes], [1, 0]);
});
test("cancelling a response body preserves AbortError instead of becoming a contract failure", async () => {
  const controller = new AbortController();
  const client = new ApiClient({
    fetch: async () => {
      const response = json({});
      Object.defineProperty(response, "json", {
        value: async () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      });
      return response;
    },
  });
  await assert.rejects(
    client.getSession(controller.signal),
    (error) => error instanceof Error && error.name === "AbortError",
  );
});
test("the time limit passing while the answer is read is a timeout, not an unreadable answer", async () => {
  const client = new ApiClient({ timeoutMs: 20, fetch: async () => {
    const response = json({}); Object.defineProperty(response, "json", { value: () => new Promise(() => {}) }); return response;
  } });
  await assert.rejects(client.getSession(), { status: 0, code: "request_timeout", message: "The request timed out. Please try again." });
});
test("task states reject failures without a reason and mixed results/errors", () => {
  const task = {
    id: "t",
    kind: "search_intent", updatedAt: "2026-12-06T08:00:00.000Z",
    status: "pending",
    result: null,
    error: null,
  };
  assert.equal(decodeTask(task).status, "pending");
  for (const value of [
    { ...task, status: "failed" },
    { ...task, status: "succeeded", error: { code: "failed", message: "Failed.", retryable: false } },
    { ...task, result: { search: {} } },
  ])
    assert.throws(() => decodeTask(value));
});
test("task polling rejects a different identity before applying a result", async () => {
  const client = new ApiClient({
    fetch: async () =>
      json({
        id: "other",
        kind: "search_intent", updatedAt: "2026-12-06T08:00:00.000Z",
        status: "pending",
        result: null,
        error: null,
      }),
  });
  await assert.rejects(
    pollTask(client, "expected", new AbortController().signal),
    (error) => error instanceof ApiError && error.code === "unexpected_task",
  );
});
test("position sources and first-observed timestamps are validated before use", () => {
  const job = {
    id: "job",
    title: "Librarian",
    company: { id: "company", name: "Library" },
    sourceUrl: "https://example.test/jobs/1",
    firstObserved: "2026-10-31T10:00:00Z",
  };
  assert.equal(decodeJob(job).sourceUrl, job.sourceUrl);
  assert.deepEqual(decodeJob({ ...job, skills: ["Go", "Terraform"] }).skills, ["Go", "Terraform"]);
  assert.throws(() => decodeJob({ ...job, skills: [{ id: "1", name: "Go" }] }), /skill/);
  for (const firstObserved of ["123", "1/2/2026", "2026-02-30T10:00:00Z"])
    assert.throws(() => decodeJob({ ...job, firstObserved }));
  for (const sourceUrl of [
    "javascript:alert(1)",
    "https://user:password@example.test/",
  ])
    assert.throws(() => decodeJob({ ...job, sourceUrl }));
});
test("a delayed unauthorized response from an old account cannot clear a newer session", async () => {
  let release: (response: Response) => void = () => {},
    expired = 0,
    first = true;
  const deferred = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const client = new ApiClient({
    onSessionExpired: () => expired++,
    fetch: async (_url, init) => {
      if (first) {
        first = false;
        return deferred;
      }
      assert.equal(new Headers(init?.headers).get("X-CSRF-Token"), "new-csrf");
      return json({});
    },
  });
  client.setSession(session());
  const pending = assert.rejects(client.deleteSearch("old"));
  client.setSession({
    ...session(),
    csrfToken: "new-csrf",
    user: { id: "new", email: "new-reader@example.test" },
  });
  release(
    json(
      { error: { code: "unauthenticated", message: "Old account expired." } },
      401,
    ),
  );
  await pending;
  assert.equal(expired, 0);
  await client.logout();
});
test("cancellation wins even if an injected transport finishes a valid unauthorized body afterward", async () => {
  const controller = new AbortController();
  let expired = 0;
  const client = new ApiClient({
    onSessionExpired: () => expired++,
    fetch: async () => {
      const response = json(
        { error: { code: "unauthenticated", message: "Expired." } },
        401,
      );
      const body = response.json.bind(response);
      Object.defineProperty(response, "json", {
        value: async () => {
          const result: unknown = await body();
          controller.abort();
          return result;
        },
      });
      return response;
    },
  });
  client.setSession(session());
  await assert.rejects(
    client.deleteSearch("s", controller.signal),
    (error) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(expired, 0);
});

test('only an exact explicit route locale supplies the request header and clearing removes it', async () => {
  const calls: {path: string; headers: Headers; body: BodyInit | null | undefined}[] = [];
  const client = new ApiClient({fetch: async (path, init) => {
    calls.push({path:String(path),headers:new Headers(init?.headers),body:init?.body});
    return json({});
  }});
  client.setSession(session());
  await client.request('/preferences', value => value);
  assert.equal(calls.at(-1)?.headers.has('X-Justup-Locale'), false);
  for (const locale of ['en','de','fr','it','es'] as const) {
    client.setExplicitRequestLocale(locale);
    await client.request('/session', value => value);
    assert.equal(calls.at(-1)?.headers.get('X-Justup-Locale'), locale);
  }
  client.setExplicitRequestLocale('it');
  const query = 'My exact query: accueil, 30h, no weekends';
  await client.request('/searches', value => value, {method:'POST',body:{query}});
  assert.equal(calls.at(-1)?.headers.get('X-Justup-Locale'), 'it');
  assert.deepEqual(JSON.parse(String(calls.at(-1)?.body)), {query});
  for (const invalid of ['esp','it-IT','IT','en,de','it\r\nX-Other: value','',undefined]) {
    assert.throws(() => client.setExplicitRequestLocale(invalid as never), /Invalid explicit interface locale/);
  }
  client.setExplicitRequestLocale(null);
  await client.request('/session', value => value);
  assert.equal(calls.at(-1)?.headers.has('X-Justup-Locale'), false);
  assert.equal(calls.some(call => call.path.includes('locale=')), false);
});

test('company identity reads reject mismatched successful responses before public rendering', async () => {
  const company = { id: 'expected', name: 'Reported company' };
  for (const wrapped of [false, true]) {
    const client = new ApiClient({ fetch: async () => json(wrapped ? { company } : company) });
    assert.equal((await client.getCompany('expected')).name, 'Reported company');
    await assert.rejects(client.getCompany('different'), { message: 'The company directory could not be verified. Please try again shortly.' });
    const moved = new ApiClient({ fetch: async () => json({ ...company, movedFrom: 'earlier' }) });
    assert.equal((await moved.getCompany('earlier')).id, 'expected');
    await assert.rejects(moved.getCompany('different'), TypeError);
  }
});

test("an error states a wait under two minutes in seconds, up to an hour in minutes and a longer one in hours, rounded up", () => {
  const wait = (retryAfter?: number) => errorText(new ApiError(429, "search_limit", "Limit reached.", undefined, retryAfter));
  assert.equal(wait(), "Limit reached.");
  assert.equal(wait(1), "Limit reached. Try again after 1 second.");
  assert.equal(wait(2), "Limit reached. Try again after 2 seconds.");
  assert.equal(wait(119), "Limit reached. Try again after 119 seconds.");
  assert.equal(wait(121), "Limit reached. Try again after 3 minutes.");
  assert.equal(wait(3600), "Limit reached. Try again after 60 minutes.");
  assert.equal(wait(3601), "Limit reached. Try again after 2 hours.");
  assert.equal(wait(86_400), "Limit reached. Try again after 24 hours.");
  const used = "Today’s free searches are used up. They are back at 00:00 UTC. Your saved searches and their results still work.";
  assert.equal(errorText(new ApiError(429, "free_searches_used", used, undefined, 7200)), used, "a message that names the time needs no wait");
});

// A server whose guest cookie has run out: only the token of the latest session read is accepted.
const lapsed = (next: () => Partial<ReturnType<typeof session>> = () => ({})) => {
  const seen: { path: string; token: string | null; body: unknown }[] = [];
  let reads = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const path = String(url).replace("/api/v1", "");
    if (path === "/session") { reads++; return json({ ...session(), csrfToken: `renewed-${reads}`, ...next() }); }
    const token = new Headers(init?.headers).get("X-CSRF-Token");
    seen.push({ path, token, body: JSON.parse(String(init?.body)) });
    return token === `renewed-${reads}` ? json({ ok: true }) : json({ error: { code: "forbidden", message: "This request is not allowed." } }, 403);
  };
  return { fetcher, seen, reads: () => reads };
};
const post = (client: ApiClient, path: string, body: unknown = {}) => client.request(path, value => value, { method: "POST", body });

test("a signed-out request refused for a lapsed token renews it once and is sent again unchanged", async () => {
  const server = lapsed(), renewed: unknown[] = [];
  const client = new ApiClient({ fetch: server.fetcher, onGuestTokenRenewed: token => renewed.push(token) });
  client.setSession(session());
  assert.deepEqual(await Promise.all([post(client, "/visitor/searches", { query: "a" }), post(client, "/visitor/viewed", { jobId: "b" })]), [{ ok: true }, { ok: true }]);
  assert.equal(server.reads(), 1); assert.deepEqual(renewed, [{ csrfToken: "renewed-1", visitor: null }]);
  assert.deepEqual(server.seen.map(call => call.token), ["test-only", "test-only", "renewed-1", "renewed-1"]);
  assert.deepEqual(server.seen.filter(call => call.path === "/visitor/searches").map(call => call.body), [{ query: "a" }, { query: "a" }]);
  // The next request uses the new token at once.
  await post(client, "/visitor/viewed"); assert.equal(server.seen.length, 5); assert.equal(server.reads(), 1);
});
test("a request refused again after the renewal is reported and not sent a third time", async () => {
  let posts = 0;
  const client = new ApiClient({ fetch: async url => { if (String(url).endsWith("/session")) return json({ ...session(), csrfToken: "renewed" }); posts++; return json({ error: { code: "forbidden" } }, 403); } });
  client.setSession(session());
  await assert.rejects(post(client, "/visitor/searches"), { status: 403, code: "forbidden" }); assert.equal(posts, 2);
});
test("a renewal never sends the request for another reader, for an account or for another refusal", async () => {
  const visitor = (id: string) => ({ visitor: { id, expiresAt: "2026-12-22T12:00:00.000Z" } }), one = "visitor-1", other = "visitor-2";
  for (const [mine, next] of [[{}, { user: { id: "new", email: "new@example.test" } }], [visitor(one), { visitor: null }], [visitor(one), visitor(other)]] as [object, Partial<ReturnType<typeof session>>][]) {
    const server = lapsed(() => next), changed: Session[] = []; let renewed = 0;
    const client = new ApiClient({ fetch: server.fetcher, onReaderChanged: found => changed.push(found), onGuestTokenRenewed: () => renewed++ });
    client.setSession({ ...session(), ...mine });
    await assert.rejects(post(client, "/visitor/searches"), { name: "AbortError" });
    assert.deepEqual([server.seen.length, changed.length, renewed], [1, 1, 0]);
    assert.deepEqual([changed[0]?.user ?? null, changed[0]?.visitor ?? null], [next.user ?? null, next.visitor ?? null]);
  }
  const account = lapsed(), signedIn = new ApiClient({ fetch: account.fetcher });
  signedIn.setSession({ ...session(), user: { id: "reader", email: "reader@example.test" } });
  await assert.rejects(post(signedIn, "/searches"), { code: "forbidden" }); assert.deepEqual([account.seen.length, account.reads()], [1, 0]);
  let calls = 0; const refused = new ApiClient({ fetch: async () => { calls++; return json({ error: { code: "rate_limit" } }, 429); } });
  refused.setSession(session()); await assert.rejects(post(refused, "/visitor/searches"), { code: "rate_limit" }); assert.equal(calls, 1);
});
test("a visitor workspace that started after the last session read keeps the reader", async () => {
  const server = lapsed(() => ({ visitor: { id: "visitor-1", expiresAt: "2026-12-22T12:00:00.000Z" } })), client = new ApiClient({ fetch: server.fetcher });
  client.setSession(session()); assert.deepEqual(await post(client, "/visitor/searches"), { ok: true });
});
test("the visitor of a first save is read once, and nobody else is asked for", async () => {
  const visitor = { id: "visitor-1", expiresAt: "2026-12-22T12:00:00.000Z" }, server = lapsed(() => ({ visitor })), found: unknown[] = [];
  const client = new ApiClient({ fetch: server.fetcher, onGuestTokenRenewed: renewed => found.push(renewed) });
  await client.learnVisitor(); assert.equal(server.reads(), 0);
  client.setSession(session()); await Promise.all([client.learnVisitor(), client.learnVisitor()]); await client.learnVisitor();
  assert.equal(server.reads(), 1); assert.deepEqual(found, [{ csrfToken: "renewed-1", visitor }]);
  client.setSession({ ...session(), user: { id: "reader", email: "reader@example.test" } }); await client.learnVisitor(); assert.equal(server.reads(), 1);
});
test("a visitor found by a renewal is the reader a later renewal compares with", async () => {
  let id = "visitor-1", valid = "renewed-1", reads = 0, changed = 0;
  const client = new ApiClient({ onReaderChanged: () => changed++, fetch: async (url, init) => {
    if (String(url).endsWith("/session")) return json({ ...session(), csrfToken: `renewed-${++reads}`, visitor: { id, expiresAt: "2026-12-22T12:00:00.000Z" } });
    return new Headers(init?.headers).get("X-CSRF-Token") === valid ? json({ ok: true }) : json({ error: { code: "forbidden" } }, 403);
  } });
  client.setSession(session()); await post(client, "/visitor/searches"); assert.equal(changed, 0);
  id = "visitor-2"; valid = "renewed-2";
  await assert.rejects(post(client, "/visitor/searches"), { name: "AbortError" }); assert.equal(changed, 1);
});
test('a lookup whose task record is gone is over, like a failed one; other errors are not', async () => {
  let status = 404;
  const client = new ApiClient({ fetch: async () => status === 404
    ? new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }), { status: 404, headers: { 'content-type': 'application/json' } })
    : json({ id: 'lookup', kind: 'company_resolution', updatedAt: '2026-12-06T08:00:00.000Z', status: 'failed', result: null, error: { code: 'task_failed', message: 'This task could not finish.', retryable: true } }) });
  client.setSession(session());
  const gone = await pollTask(client, 'lookup', new AbortController().signal).then(() => null, (error: unknown) => error);
  assert.equal(taskOver(gone), true);
  status = 200;
  const failed = await pollTask(client, 'lookup', new AbortController().signal).then(() => null, (error: unknown) => error);
  assert.equal(taskOver(failed), true);
  assert.equal(taskOver(new ApiError(503, 'dependency_unavailable', 'Unavailable.')), false);
  assert.equal(taskOver(new ApiError(429, 'rate_limit', 'Too many requests.')), false);
});

test('address change, undo, 2-way deletion and conflict details pass through the client cleanly', async () => {
  const calls: { method: string; url: string; body: unknown }[] = [];
  let signals = 0;
  const changedAt = '2026-12-10T12:00:00.000Z', undoUntil = '2026-12-24T12:00:00.000Z', closedAt = '2026-12-12T12:00:00.000Z';
  const sessionBody = {
    user: { id: 'reader', email: 'new@example.test' },
    addressChange: { changedAt, undoUntil },
    visitor: null,
    csrfToken: 'csrf-1',
    access: { kind: 'paid', fullAccess: true, legacy: false, billingEnabled: true, renewalStopped: true },
    plusOnSale: true,
    capabilities: { search: true },
    authentication: { method: 'email_code', loginEnabled: true, codesEnabled: true, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale: 'en', reviewedLocale: 'en', fallback: false, reviewed: true, version: 'v1', privacyUrl: '/privacy.html', usageUrl: '/usage.html' },
  };
  let nextResponse: Response = json({});
  const client = new ApiClient({
    onAuthenticationChanged: () => signals++,
    fetch: async (url, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return nextResponse;
    },
  });
  client.setSession(session());

  nextResponse = json({ requested: true }, 202);
  await client.requestAddressCode({ email: 'new@example.test', personCheck: 'tok-1' });
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/v1/account/address-code', body: { email: 'new@example.test', personCheck: 'tok-1' } });

  nextResponse = json({ ...sessionBody, hasStripeCustomer: true }, 200);
  const changed = await client.confirmAddressChange('12345678');
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/v1/account/address', body: { code: '12345678' } });
  assert.equal(changed.hasStripeCustomer, true);
  assert.equal(changed.session.user?.email, 'new@example.test');
  assert.equal(signals, 0);

  nextResponse = json({ error: { code: 'address_changed', message: 'The address of this account was changed.', changedAt, undoUntil, closedAt } }, 409);
  const conflict = await client.signIn('12345678').then(() => null, (error: unknown) => error);
  assert.ok(conflict instanceof ApiError);
  assert.equal(conflict.code, 'address_changed');
  assert.deepEqual(conflict.details, { changedAt, undoUntil, closedAt });

  nextResponse = json({ ...sessionBody, user: { id: 'reader', email: 'old@example.test' }, addressChange: null, undone: true, wasClosed: true }, 200);
  const undone = await client.undoAddressChange('12345678');
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/v1/auth/address-undo', body: { code: '12345678' } });
  assert.equal(undone.wasClosed, true);
  assert.equal(undone.session.access.renewalStopped, true);
  assert.equal(signals, 1);

  nextResponse = json({ error: { code: 'account_closed', message: 'This account is closed.', closedAt, deleteAt: undoUntil } }, 409);
  const closedError = await client.signIn('87654321').then(() => null, (error: unknown) => error);
  assert.ok(closedError instanceof ApiError);
  assert.equal(closedError.code, 'account_closed');
  assert.deepEqual(closedError.details, { closedAt, deleteAt: undoUntil });

  nextResponse = json({ requested: true, target: 'current' }, 202);
  const delCode = await client.requestDeletionCode({ target: 'current', personCheck: 'tok-2' });
  assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/v1/account/deletion-code', body: { target: 'current', personCheck: 'tok-2' } });
  assert.deepEqual(delCode, { requested: true, target: 'current' });

  nextResponse = json({ deleted: false, closed: true, closedAt, deleteAt: undoUntil }, 200);
  const closedResult = await client.deleteAccount('12345678');
  assert.deepEqual(closedResult, { closed: true, closedAt, deleteAt: undoUntil });
  assert.equal(signals, 2);
});
