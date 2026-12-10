// Public company news must be comparable facts with bounded identities, never guessed history.
import test from "node:test";
import assert from "node:assert/strict";
import { decodeHiringWire } from "./decode.ts";
// @ts-expect-error The browser fixtures are untyped JavaScript shared with Playwright.
import { editorialWireEdition, serverWireEdition } from "../../../tests/browser/hiring-wire-fixture.mjs";

type Raw = { state: "published"; edition: Record<string, any> & { items: Record<string, any>[] } };
const published = (): Raw => serverWireEdition();
const editorial = (): Raw => editorialWireEdition();
// The decoder ignores the service's generated English sentence.
const withoutHeadline = (raw: Raw) => ({ ...raw, edition: { ...raw.edition, items: raw.edition.items.map(({ headline: _, ...item }) => item) } });
test("public editions retain published comparison facts and honest unavailable state", () => {
  const raw = published(), value = decodeHiringWire(raw);
  assert.equal(value.state, "published");
  assert.deepEqual(value, withoutHeadline(raw));
  assert.equal(value.edition?.items[0]?.headlines, undefined);
  assert.equal(value.edition?.items[0]?.activity.daily, undefined);
  assert.deepEqual(decodeHiringWire({ state: "unavailable", edition: null }), { state: "unavailable", edition: null });
  const zero = published();
  zero.edition.items[0]!.activity = { current: 3, previous: 0, change: 3, percentageChange: null };
  assert.equal(decodeHiringWire(zero).edition?.items[0]?.activity.percentageChange, null);
  const homepage = published();
  homepage.edition.items[0]!.company.url = "https://example.com/about/company/";
  assert.equal(decodeHiringWire(homepage).edition?.items[0]?.company.url, "https://example.com/about/company/");
});
test("malformed news dates, identities, URLs and inconsistent numbers never render as facts", () => {
  const mutations = [
    (v: Raw) => { v.edition.period.start = "2026-10-20T00:00:00.000Z"; },
    (v: Raw) => { v.edition.id = "2026-02-30"; },
    (v: Raw) => { v.edition.publishedAt = "not-a-date"; },
    (v: Raw) => { v.edition.snapshotAt = "2026-10-25T00:00:00.000Z"; },
    (v: Raw) => { v.edition.expiresAt = "2026-11-03T00:00:00.000Z"; },
    (v: Raw) => { v.edition.expiresAt = "not-a-deadline"; },
    (v: Raw) => { v.edition.items[0]!.company.id = "../private"; },
    (v: Raw) => { v.edition.items[0]!.company.url = "javascript:alert(1)"; },
    (v: Raw) => { v.edition.items[0]!.company.url = "https://127.0.0.1/"; },
    (v: Raw) => { v.edition.items[0]!.company.url = "https://example.com/path?source=jobs"; },
    (v: Raw) => { v.edition.items[0]!.activity.current = -1; },
    (v: Raw) => { v.edition.items[0]!.activity.change = 900; },
    (v: Raw) => { v.edition.items[0]!.activity.percentageChange = 500; },
    (v: Raw) => { v.edition.items.push(v.edition.items[0]!); },
    (v: Raw) => { v.edition.items = []; },
  ];
  for (const mutate of mutations) { const value = published(); mutate(value); assert.throws(() => decodeHiringWire(value), /invalid/); }
  for (const url of ["http://example.com/about/", "https://user:password@example.com/about/", "https://office.home/about/",
    "https://example.com/about/#team", "https://example.com/about/?", "https://example.com/about/#", "https://example.com/%0apath"]) {
    const value = published(); value.edition.items[0]!.company.url = url;
    assert.throws(() => decodeHiringWire(value), /invalid/);
  }
  assert.throws(() => decodeHiringWire({ state: "unavailable", edition: published().edition }), /invalid/);
  assert.throws(() => decodeHiringWire({ state: "pending", edition: null }), /invalid/);
});

test("an editorial edition keeps the phrase in every language and the seven daily counts", () => {
  const raw = editorial(), value = decodeHiringWire(raw);
  assert.deepEqual(value, withoutHeadline(raw));
  for (const [index, item] of raw.edition.items.entries()) {
    assert.deepEqual(value.edition?.items[index]?.headlines, item.headlines);
    assert.deepEqual(value.edition?.items[index]?.activity.daily, item.activity.daily);
  }
  const phraseOnly = editorial();
  delete phraseOnly.edition.items[0]!.activity.daily;
  assert.equal(decodeHiringWire(phraseOnly).edition?.items[0]?.activity.daily, undefined);
  assert.equal(decodeHiringWire(phraseOnly).edition?.items[0]?.headlines?.de, "Stellenaktivität nimmt zu");
  const seriesOnly = editorial();
  delete seriesOnly.edition.items[0]!.headlines;
  assert.equal(decodeHiringWire(seriesOnly).edition?.items[0]?.headlines, undefined);
  assert.equal(decodeHiringWire(seriesOnly).edition?.items[0]?.activity.daily?.length, 7);
});
test("editorial phrases carry no figures or markup and daily counts must add up to the week", () => {
  const mutations: ((v: Raw) => void)[] = [
    v => { v.edition.items[0]!.activity.daily = [3, 4, 3, 5, 4, 6]; },
    v => { v.edition.items[0]!.activity.daily = [3, 4, 3, 5, 4, 6, 6, 0]; },
    v => { v.edition.items[0]!.activity.daily = [3, 4, 3, 5, 4, 6, 7]; },
    v => { v.edition.items[0]!.activity.daily = [3, 4, 3, 5, 4, 7.5, 4.5]; },
    v => { v.edition.items[0]!.activity.daily = [-1, 5, 3, 5, 4, 7, 8]; },
    v => { v.edition.items[0]!.activity.daily = [3, 4, 3, 5, 4, 6, null]; },
    v => { v.edition.items[0]!.activity.daily = null; },
    v => { v.edition.items[0]!.headlines = "Listing activity picks up"; },
    v => { v.edition.items[0]!.headlines = null; },
    v => { delete v.edition.items[0]!.headlines.it; },
    v => { v.edition.items[0]!.headlines.pt = "Atividade"; },
    v => { v.edition.items[0]!.headlines.en = "Listings up 35%"; },
    v => { v.edition.items[0]!.headlines.fr = "Trente annonces, soit ٣٥"; },
    v => { v.edition.items[0]!.headlines.de = "<b>Mehr</b>"; },
    v => { v.edition.items[0]!.headlines.es = ""; },
    v => { v.edition.items[0]!.headlines.en = " Listing activity picks up"; },
    v => { v.edition.items[0]!.headlines.en = "Listing\nactivity"; },
    v => { v.edition.items[0]!.headlines.en = "Listing \u202Eactivity"; },
    v => { v.edition.items[0]!.headlines.de = "Stellen\u200Baktivität"; },
    v => { v.edition.items[0]!.headlines.it = "\u2066Annunci\u2069"; },
    v => { v.edition.items[0]!.headlines.es = "Ofer\uFEFFtas"; },
    v => { v.edition.items[0]!.headlines.en = "x".repeat(81); },
    v => { v.edition.items[0]!.headlines.en = 7; },
  ];
  for (const mutate of mutations) { const value = editorial(); mutate(value); assert.throws(() => decodeHiringWire(value), /invalid/); }
  const longest = editorial();
  longest.edition.items[0]!.headlines.en = "x".repeat(80);
  assert.equal(decodeHiringWire(longest).edition?.items[0]?.headlines?.en.length, 80);
});
