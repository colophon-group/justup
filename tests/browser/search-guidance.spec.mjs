// Search-to-company guidance and source pauses use only deterministic same-origin fixtures.
import { expect, test } from "@playwright/test";
import {
  mockApi,
  search,
  job,
  completed,
  task,
  proposal,
  companyRequest,
  session,
} from "./api-fixture.mjs";
import { translate } from "../../web/src/i18n/messages.ts";
const hint = {
  code: "company_not_found",
  message: "This company is not in the catalogue.",
  companyRequestPrefill: { input: "New Museum", scope: "Public exhibitions" },
};
const unavailable = {
  ...completed([]),
  continuation: { state: "paused", cursor: null, retryAfterMs: 5000 },
  coverage: {
    state: "import_unavailable",
    description: "Listings are out of date. Results return with the next update.",
    stale: true,
    verifiedAt: null,
  },
  ai: { status: "dependency_unavailable" },
};
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
});
for (const fromProposal of [false, true]) {
  test(`${fromProposal ? "proposal" : "accepted"} warning opens an editable lead without submitting or losing search ownership`, async ({
    page,
  }) => {
    const initial = { ...search(), warnings: fromProposal ? [] : [hint] };
    const calls = await mockApi(page, {
      "GET /searches": { items: [initial] },
      "GET /searches/search-1/results": completed(),
      "PATCH /searches/search-1": {
        search: initial,
        task: task("warning-task"),
      },
      "GET /tasks/warning-task": task("warning-task", "warning", {
        proposal: proposal({ query: "Museum jobs at New Museum", warnings: [hint] }),
      }),
      "POST /company-requests": {
        status: 503,
        body: {
          error: { code: "unavailable", message: "Discovery is unavailable." },
        },
      },
    });
    await page.goto("/");
    await expect(page.locator("[data-job]")).toHaveCount(1);
    const query = fromProposal
      ? "Museum jobs at New Museum"
      : "An unsent detailed search";
    await page.locator("#query").fill(query);
    if (fromProposal) {
      await page.locator("#job-search button[type=submit]").click();
      await expect(page.locator("#confirm-search-proposal")).toBeVisible();
    }
    await page.getByRole("button", { name: "Request this company" }).click();
    await expect(page.locator("#request-query")).toHaveValue("New Museum");
    await expect(page.locator("#request-query")).toBeFocused();
    await expect(page.locator("#request-scope")).toHaveValue(
      "Public exhibitions",
    );
    expect(
      calls.some((call) =>
        [
          "POST /company-requests",
          "DELETE /company-requests/request-1",
        ].includes(call.key),
      ),
    ).toBe(false);
    await page.locator("#request-query").fill("A corrected museum");
    await page.locator("#request-scope").fill("Education team");
    await page.getByRole("link", { name: "Positions", exact: true }).click();
    await expect(page.locator("#query")).toHaveValue(query);
    if (fromProposal)
      await expect(page.locator("#confirm-search-proposal")).toBeVisible();
    await page.goto("/#request");
    await expect(page.locator("#request-query")).toHaveValue(
      "A corrected museum",
    );
    await expect(page.locator("#request-scope")).toHaveValue("Education team");
    await page.getByRole("button", { name: "Find company" }).click();
    await expect(page.locator("#request-status")).toContainText(
      "Discovery is unavailable",
    );
    const first = calls.find((call) => call.key === "POST /company-requests");
    expect(first.body).toMatchObject({
      input: "A corrected museum",
      scope: "Education team",
    });
    await page.getByRole("button", { name: "Find company" }).click();
    await expect
      .poll(
        () =>
          calls.filter((call) => call.key === "POST /company-requests").length,
      )
      .toBe(2);
    expect(
      calls.filter((call) => call.key === "POST /company-requests")[1].body,
    ).toEqual(first.body);
    await page.locator("#request-scope").fill("Education team, part time");
    await page.getByRole("button", { name: "Find company" }).click();
    await expect
      .poll(
        () =>
          calls.filter((call) => call.key === "POST /company-requests").length,
      )
      .toBe(3);
    const changed = calls.filter(
      (call) => call.key === "POST /company-requests",
    )[2].body;
    expect(changed.scope).toBe("Education team, part time");
    expect(changed.input).toBe(first.body.input);
    expect(changed.requestKey).not.toBe(first.body.requestKey);
    await page.getByRole("link", { name: "Positions", exact: true }).click();
    await expect(page.locator("#query")).toHaveValue(query);
    await expect(page.locator("[data-job]")).toHaveCount(1);
    expect(
      calls.filter((call) => call.key === "GET /searches/search-1/results"),
    ).toHaveLength(1);
  });
}
test("unverified empty import is paused until manual retry returns a genuinely completed zero", async ({
  page,
}) => {
  let attempts = 0;
  const calls = await mockApi(page, {
    "GET /searches": { items: [search()] },
    "GET /searches/search-1/results": () =>
      ++attempts === 1 ? unavailable : completed([]),
  });
  await page.goto("/");
  await expect(page.locator("#feed-status")).toContainText(
    "Listings are out of date. Results return with the next update.",
  );
  await expect(page.locator("#feed-status")).not.toContainText(
    "No matches for this search.",
  );
  await expect(page.locator("[data-job]")).toHaveCount(0);
  expect(calls.filter((call) => call.key.endsWith("/results"))).toHaveLength(1);
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await expect(page.locator("#feed-status")).toContainText(
    "No matches for this search.",
  );
  await expect(page.locator("#resume-results")).toHaveCount(0);
});
test("limited fresh listings remain searchable and qualify an empty result", async ({ page }) => {
  const fresh = { kind: "imported_snapshot", stale: false, verifiedAt: "2026-10-31T08:00:00.000Z" };
  const limited = { ...fresh, state: "limited_coverage" };
  const results = [
    { ...completed(), coverage: limited },
    { ...completed([]), coverage: limited },
    { ...completed([]), coverage: fresh },
  ];
  let reads = 0;
  await mockApi(page, {
    "GET /searches": { items: [search()] },
    "GET /searches/search-1/results": () => results[reads++],
  });
  await page.goto("/");
  const status = page.locator("#feed-status");
  await expect(page.locator("[data-job]")).toHaveCount(1);
  await expect(status).toContainText("Search coverage is limited.");

  const refresh = page.getByRole("button", { name: "Check for new positions" });
  await refresh.click();
  await expect(page.locator("[data-job]")).toHaveCount(0);
  await expect(status).toContainText("No matches in the available listings.");
  await expect(status).toContainText("Try changing your search, or ask us to add a company.");
  await expect(status).toContainText("Search coverage is limited.");
  await expect(status).not.toContainText("No matches for this search.");

  await refresh.click();
  await expect(status).toContainText("No matches for this search.");
  await expect(status).not.toContainText("Search coverage is limited.");
});
test("an empty followed-only search says whether anything is followed and what to do next", async ({ page }) => {
  let items = [];
  await mockApi(page, {
    "GET /session": session({ capabilities: { ...session().capabilities, follows: true } }),
    "GET /follows": () => ({ accountId: "reader", revision: items.length, items, invalidatedSearchIds: [] }),
    "GET /searches": { items: [{ ...search(), options: { followedOnly: true, postingLanguages: [] } }] },
    "GET /searches/search-1/results": completed([]),
  });
  await page.goto("/");
  const status = page.locator("#feed-status");
  await expect(status).toContainText("Follow a company to start your edition.");
  await expect(status.getByRole("link", { name: "Browse companies ↗", exact: true })).toHaveAttribute("href", "/companies");
  items = [{ companyId: "library", followedAt: "2026-10-31T08:00:00.000Z" }];
  await page.reload();
  await expect(status).toContainText("No matches from your followed companies.");
  await expect(status).toContainText("Try changing your search or turn off the followed-company limit.");
  await expect(status.getByRole("link")).toHaveCount(0);
});
test("a page for another search revision shows a translated error", async ({ page }) => {
  await mockApi(page, { "GET /searches": { items: [search()] }, "GET /searches/search-1/results": completed([], 2) });
  await page.goto("/de/");
  await expect(page.locator("#feed-status")).toContainText(translate("de", "The service returned an unreadable response. Please retry."));
});
test("a page that repeats its cursor shows a translated error and keeps the listed jobs", async ({ page }) => {
  const calls = await mockApi(page, {
    "GET /searches": { items: [search()] },
    "GET /searches/search-1/results": () => ({ ...completed([job(1)]), continuation: { state: "open", cursor: "next", retryAfterMs: null } }),
  });
  await page.goto("/de/");
  await expect(page.locator("[data-job]")).toHaveCount(1);
  await page.locator("#feed-tail").scrollIntoViewIfNeeded();
  await expect(page.locator("#feed-status")).toContainText(translate("de", "The service returned an unreadable response. Please retry."));
  await expect(page.locator("[data-job]")).toHaveCount(1);
  expect(calls.filter((call) => call.key.endsWith("/results"))).toHaveLength(2);
});
test("a newly stale page clears visible jobs and discards unverified page items before cursor validation; retry can return the same ids", async ({
  page,
}) => {
  let attempts = 0;
  const calls = await mockApi(page, {
    "GET /searches": { items: [search()] },
    "GET /searches/search-1/results": () => {
      attempts++;
      if (attempts === 1)
        return {
          ...completed([job(1)]),
          hiddenMatches: { count: 9, status: 'exact' },
          coverage: { stale: false, verifiedAt: "2026-10-31T08:00:00Z" },
          continuation: { state: "open", cursor: "next", retryAfterMs: null },
        };
      if (attempts === 2)
        return {
          ...unavailable,
          items: [job(2)],
          continuation: { state: "paused", cursor: "next", retryAfterMs: 5000 },
        };
      return completed([job(1)]);
    },
  });
  await page.goto("/");
  await expect(page.locator("[data-job]")).toHaveCount(1);
  await page.locator("#query").fill("Unsent search detail");
  await page.locator("#feed-tail").scrollIntoViewIfNeeded();
  await expect(page.locator("#feed-status")).toContainText(
    "Listings are out of date. Results return with the next update.",
  );
  await expect(page.locator("[data-job]")).toHaveCount(0);
  await expect(page.locator("#access-notice")).toHaveCount(0);
  await expect(page.locator("#feed-status")).not.toContainText("repeated");
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await expect(page.locator("[data-job]")).toHaveCount(1);
  await expect(page.locator("#feed")).toContainText("Librarian 1");
  await expect(page.locator("#query")).toHaveValue("Unsent search detail");
  expect(
    calls
      .filter((call) => call.key.endsWith("/results"))[2]
      .url.searchParams.has("cursor"),
  ).toBe(false);
});
test("an open page follows the age of the listings and recovers without a reload", async ({ page }) => {
  const updated = "2026-12-06T08:05:00.000Z", hour = 3_600_000, start = Date.parse(updated);
  let now = start + 2.9 * hour, sweep = start, failed = false;
  const results = () => {
    if (failed) return { status: 503, body: { error: { code: "unavailable", message: "Unavailable." } } };
    const age = now - sweep, current = age < 3 * hour, stale = age >= 24 * hour, iso = value => new Date(value).toISOString();
    const coverage = { kind: "imported_snapshot", verifiedAt: iso(sweep), current, stale, changesAt: stale ? null : iso(sweep + (current ? 3 : 24) * hour) };
    return stale ? { ...unavailable, asOf: iso(now), coverage: { ...unavailable.coverage, ...coverage } }
      : { ...completed([job(sweep === start ? 1 : 2)]), asOf: iso(now), coverage };
  };
  await page.clock.install();
  await mockApi(page, { "GET /searches": { items: [search()] }, "GET /searches/search-1/results": results });
  await page.goto("/de/");
  const time = await page.evaluate(value => new Intl.DateTimeFormat("de", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(value)), updated);
  const said = translate("de", "Listings updated {time}", { time }), heading = page.locator("#search-results h1"), status = page.locator("#live-status");
  const pass = async ms => { now += ms; await page.clock.fastForward(ms); };
  await expect(heading).toHaveText(translate("de", "Just in."));
  await expect(status).not.toContainText(said);
  await pass(0.1 * hour + 5000);
  await expect(status).toContainText(said);
  await expect(heading).toHaveText(translate("de", "Positions"));
  await expect(page.locator("[data-job]")).toHaveCount(1);
  await pass(21 * hour);
  await expect(page.locator("#feed-status")).toContainText(translate("de", "Listings are out of date. Results return with the next update."));
  await expect(page.locator("[data-job]")).toHaveCount(0);
  failed = true; await pass(65_000);
  await expect(page.locator("#retry-results")).toBeVisible();
  failed = false; sweep = now; await pass(65_000);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(1);
  await expect(heading).toHaveText(translate("de", "Just in."));
  await expect(status).not.toContainText(said.slice(0, 20));
});
test("the first update after an age of 3 hours replaces the rows, so withdrawn positions go", async ({ page }) => {
  const at = "2026-12-06T12:00:00.000Z", verifiedAt = "2026-12-06T08:05:00.000Z";
  let result = { ...completed([job(1), job(2)]), asOf: at, coverage: { kind: "imported_snapshot", verifiedAt, current: false, stale: false, changesAt: "2026-12-07T08:05:00.000Z" } };
  await page.clock.install();
  await mockApi(page, { "GET /searches": { items: [search()] }, "GET /searches/search-1/results": () => result });
  await page.goto("/");
  await expect(page.locator("[data-job]")).toHaveCount(2);
  await expect(page.locator("#search-results h1")).toHaveText("Positions");
  result = { ...completed([job(2), job(3)]), asOf: at, coverage: { kind: "imported_snapshot", verifiedAt: at, current: true, stale: false, changesAt: "2026-12-06T15:00:00.000Z" } };
  await page.clock.fastForward(65_000);
  await expect(page.locator("#search-results h1")).toHaveText("Just in.");
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(0);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(1);
  await page.clock.runFor(5000);
  await expect(page.locator('[data-job="job-3"]')).toHaveCount(1);
  await expect(page.locator(".new-badge")).toHaveCount(0);
});
test("a failed first read does not announce new positions", async ({ page }) => {
  await mockApi(page, { "GET /searches": { items: [search()] }, "GET /searches/search-1/results": { status: 503, body: { error: { code: "unavailable", message: "Unavailable." } } } });
  await page.goto("/");
  await expect(page.locator("#retry-results")).toBeVisible();
  await expect(page.locator("#search-results h1")).toHaveText("Positions");
});
test("loading more is not lost to the read that checks the age of the listings", async ({ page }) => {
  const coverage = { kind: "imported_snapshot", verifiedAt: "2026-12-06T08:05:00.000Z", current: false, stale: false, changesAt: "2026-12-07T08:05:00.000Z" };
  const first = { ...completed([job(1)]), asOf: "2026-12-06T12:00:00.000Z", coverage, continuation: { state: "open", cursor: "next", retryAfterMs: null } };
  let reads = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.clock.install();
  await mockApi(page, { "GET /searches": { items: [search()] }, "GET /searches/search-1/results": async ({ url }) => {
    if (url.searchParams.has("cursor")) return { ...completed([job(2)]), asOf: first.asOf, coverage };
    if (++reads > 1) await held;
    return first;
  } });
  await page.goto("/");
  await expect(page.locator('[data-job="job-1"]')).toHaveCount(1);
  await page.clock.fastForward(65_000);
  await expect.poll(() => reads).toBe(2);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(0);
  await page.locator("#feed-tail").scrollIntoViewIfNeeded();
  await page.clock.runFor(5000);
  await expect(page.locator('[data-job="job-2"]')).toHaveCount(1);
  release();
});
test("prefill replaces only local discovery state and sends no rejection or new request until submit", async ({
  page,
}) => {
  const calls = await mockApi(page, {
    "GET /searches": { items: [{ ...search(), warnings: [hint] }] },
    "GET /searches/search-1/results": completed(),
    "POST /company-requests": { request: companyRequest() },
  });
  await page.goto("/#request");
  await page.locator("#request-query").fill("Old candidate");
  await page.getByRole("button", { name: "Find company" }).click();
  await expect(page.locator("#accept-company")).toBeVisible();
  await page.getByRole("link", { name: "Positions", exact: true }).click();
  await page.getByRole("button", { name: "Request this company" }).click();
  await expect(page.locator("#request-query")).toHaveValue("New Museum");
  expect(
    calls.filter((call) => call.key === "POST /company-requests"),
  ).toHaveLength(1);
  expect(calls.some((call) => call.key.startsWith("DELETE"))).toBe(false);
});

test("session expiry clears a compiler-prefilled lead and scope without starting discovery", async ({
  page,
}) => {
  let expired = false;
  const calls = await mockApi(page, {
    "GET /session": () => session(expired ? { user: null } : {}),
    "GET /searches": { items: [{ ...search(), warnings: [hint] }] },
    "GET /searches/search-1/results": () =>
      expired
        ? {
            status: 401,
            body: {
              error: {
                code: "session_expired",
                message: "Your session expired.",
              },
            },
          }
        : completed(),
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Request this company" }).click();
  await expect(page.locator("#request-query")).toHaveValue("New Museum");
  await expect(page.locator("#request-scope")).toHaveValue(
    "Public exhibitions",
  );
  await page.getByRole("link", { name: "Positions", exact: true }).click();
  expired = true;
  await page.locator("#refresh-results").click();
  await expect(page.locator("#sign-in-dialog")).toBeVisible();
  await page
    .getByRole("button", { name: "Close sign in", exact: true })
    .click();
  await expect(page.locator("#request-query")).toHaveValue("");
  await expect(page.locator("#request-scope")).toHaveValue("");
  expect(calls.some((call) => call.key === "POST /company-requests")).toBe(
    false,
  );
});
