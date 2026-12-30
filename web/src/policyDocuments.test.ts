// Public policy delivery contracts; no credentials, APIs, providers or JavaScript required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CONTACT, en, enWithoutPlus, FACTS, MAILBOX, OPERATOR, PLUS, PLUS_KEYS, POLICY_DATE, POLICY_LOCALES, policySections, policyVersion } from "../policies/content.ts";
// @ts-expect-error The server is untyped JavaScript.
import { describeNotices } from "../../server/policy-proof.mjs";
import { effectiveDate, escapeHtml, policyCopy, policyDocuments, policyPath, policySearchPath } from "../policies/render.ts";
import { policyDocumentsPlugin, policyStylesheet } from "../policies/vite.ts";
import { translate } from "./i18n/messages.ts";

const placeholders = (text: string) => [...text.matchAll(/\{\{([^}]+)\}\}/g)].map(match => match[1]).sort();

// Both sets are checked in every run; a build carries the one PLUS names.
const SETS = [false, true] as const;
/** The texts a set shows, as [key, text]. */
const shown = (locale: typeof POLICY_LOCALES[number], plus: boolean) => Object.entries(policyCopy(locale, plus)).filter(([key]) => plus || !PLUS_KEYS.has(key));

for (const plus of SETS) {
  const date = "2027-01-21", set = plus ? "with Plus" : "without Plus";
  test(`${set}: every locale has complete aligned plain-text copy and identical shared facts`, () => {
    assert.deepEqual(POLICY_LOCALES, ["en", "de", "fr", "it", "es"]);
    const english = policyCopy("en", plus);
    for (const locale of POLICY_LOCALES) {
      const copy = policyCopy(locale, plus);
      assert.deepEqual(Object.keys(copy).sort(), Object.keys(en).sort(), locale);
      for (const key of Object.keys(en) as (keyof typeof en)[]) {
        assert.ok(copy[key].trim(), `${locale}: ${key}`);
        assert.deepEqual(placeholders(copy[key]), placeholders(english[key]), `${locale}: ${key} facts`);
        assert.doesNotMatch(copy[key], /<[^>]*>|\bTODO\b|[[\]]/, `${locale}: ${key} must be complete plain text`);
        const translated = key === "status.body" || /^(privacy|usage)\.\w+\.(?!heading$)/.test(key);
        if (locale !== "en" && translated) assert.notEqual(copy[key], english[key], `${locale}: ${key} is actually translated`);
      }
    }
    for (const value of Object.values(english)) {
      for (const fact of placeholders(value)) assert.ok(["effectiveDate", "address", "mailboxProvider"].includes(fact!) || Object.hasOwn(FACTS, fact!), fact);
    }
  });

  test(`${set}: ten approved notices carry one version, set, operator and complete local navigation`, () => {
    const documents = policyDocuments({ plus, date });
    assert.equal(documents.size, 10);
    for (const locale of POLICY_LOCALES) {
      for (const kind of ["privacy", "usage"] as const) {
        const html = documents.get(policyPath(kind, locale))!, sections = policySections(kind, plus);
        // The deployment checks read at most 256 KiB of a notice.
        assert.ok(Buffer.byteLength(html) < 64 * 1024, `${locale}: ${kind}: size`);
        assert.match(html, new RegExp(`<html lang="${locale}">`));
        assert.ok(html.includes(`data-policy-status="approved" data-policy-version="${policyVersion(plus, date)}" data-policy-reviewed="true"`));
        assert.ok(html.includes(`<meta name="justup-policy-plus" content="${plus}">`));
        assert.ok(html.includes(effectiveDate(locale, date)));
        assert.match(html, /name="justup-policy-reviewed" content="true"/);
        assert.doesNotMatch(html, /name="robots"/, "The answer's header alone says whether a notice may be indexed");
        assert.match(html, /default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'/);
        assert.ok(html.includes(OPERATOR));
        const country = { en: "Switzerland", de: "Schweiz", fr: "Suisse", it: "Svizzera", es: "Suiza" }[locale];
        assert.ok(html.includes(`Route d&#39;Oron 5, 1010 Lausanne, ${country}`));
        assert.equal([...html.matchAll(new RegExp(`href="${policySearchPath(locale)}"`, "g"))].length, 3);
        assert.ok(html.includes(`href="mailto:${CONTACT}"`));
        // The only address outside Justup is Cloudflare's own notice about the check before a sign-in code.
        const outside = `<a href="${FACTS.turnstileNotice}">${FACTS.turnstileNotice}</a>`;
        assert.equal(html.split(outside).length - 1, kind === "privacy" ? 1 : 0);
        assert.doesNotMatch(html.replace(outside, ""), /<script|<iframe|<form|\{\{|https?:\/\//i);
        assert.match(html, /<link rel="stylesheet" href="\/policies.css">/);
        assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/justup-icon.svg">/);
        assert.match(html, /<a class="policy-brand" [^>]*aria-label="[^"]+"><img src="\/justup-wordmark.svg" alt=""/);
        assert.ok(html.includes('class="policy-document"'));
        assert.equal([...html.matchAll(/<li><a href="#/g)].length, sections.length);
        for (const [id, , paragraphs] of sections) {
          assert.ok(html.includes(`aria-labelledby="${id}"`), `${locale}: ${kind}: ${id}`);
          assert.ok(html.includes(`href="#${id}"`), `${locale}: ${kind}: section index targets ${id}`);
          for (const key of paragraphs) assert.ok(html.includes(`data-copy="${key}"`), key);
        }
        assert.equal([...html.matchAll(/data-copy=/g)].length, sections.reduce((sum, [, , paragraphs]) => sum + paragraphs.length, 0));
        for (const language of POLICY_LOCALES) assert.ok(html.includes(`href="${policyPath(kind, language)}" lang="${language}" hreflang="${language}"`));
      }
    }
  });

  test(`${set}: every language names the providers in use and no other company or unfinished product`, () => {
    const absent = /OpenAI|Codex|ChatGPT|Anthropic|Claude|Apple|Microsoft|LinkedIn|App Store|Managed Payments/;
    const unfinished = /(?<!\p{L})(test(?! or carry out a restore)|preview|beta|trial|invit\p{L}*|coming soon|Testversion|Vorschau|Einladung\p{L}*|demnächst|essai|aperçu|bientôt|prova|anteprima|prossimamente|prueba|próximamente)(?!\p{L})/iu;
    for (const locale of POLICY_LOCALES) {
      const providers = policyCopy(locale, plus)["privacy.hosting.processors"];
      for (const provider of ["Cloudflare", "Hetzner", "Google", "TypeSafe", "Resend", ...plus ? ["Stripe"] : []]) assert.ok(providers.includes(provider), `${locale}: ${provider}`);
      for (const [key, value] of shown(locale, plus)) {
        assert.doesNotMatch(value, absent, `${locale}: ${key}`);
        assert.doesNotMatch(value, unfinished, `${locale}: ${key}`);
      }
    }
  });

  test(`${set}: the German notices say du`, () => {
    // At the start of a sentence these words can also mean "it", "they" and "their".
    for (const [key, value] of shown("de", plus)) assert.doesNotMatch(value, /[a-zäöüß,:;] (Sie|Ihnen|Ihre?[mnrs]?)\b/, key);
  });

  test(`${set}: the notices use the words of the interface`, () => {
    for (const locale of POLICY_LOCALES) {
      const copy = policyCopy(locale, plus);
      for (const [key, words] of [["usage.companies.effects", "Being added"], ["privacy.browser.state", "Reduce motion"], ["privacy.retention.delete", "Settings"]] as const) {
        assert.ok(copy[key].includes(translate(locale, words)), `${locale}: ${key} says "${translate(locale, words)}"`);
      }
      assert.ok(copy["privacy.accounts.visitor"].includes(copy["privacy.retention.heading"]), `${locale}: the visitor paragraph names the section on deletion`);
    }
  });
}

test("a build carries one set, and the sets never share a version", () => {
  assert.deepEqual(policyDocuments(), policyDocuments({ plus: PLUS }));
  for (const date of [null, "2027-01-21"]) assert.notEqual(policyVersion(true, date), policyVersion(false, date));
  for (const plus of SETS) assert.ok(policyVersion(plus, "2027-01-21").startsWith("2027-01-21."));
});

test("notices without a date are drafts that no release takes", async () => {
  const drafts = policyDocuments({ date: null }), approved = policyDocuments({ date: "2027-01-21" });
  for (const html of drafts.values()) assert.match(html, /name="justup-policy-status" content="draft"[^]*name="justup-policy-reviewed" content="false"/);
  await assert.rejects(describeNotices(async (path: string) => drafts.get(`/${path}`)), /Not an approved notice/);
  assert.equal((await describeNotices(async (path: string) => approved.get(`/${path}`))).plus, PLUS);
  assert.match(POLICY_DATE ?? "2027-01-21", /^\d{4}-\d{2}-\d{2}$/);
});

// Fails until the operator has named them, so that no release shows "[company, country]".
test("the notices name the company that provides our mailbox, and its country in every language", () => {
  assert.ok(MAILBOX, "Fill in MAILBOX in web/policies/content.ts.");
  assert.ok(MAILBOX.company.trim());
  for (const locale of POLICY_LOCALES) assert.ok(MAILBOX.country[locale].trim(), locale);
});

test("without Plus no notice names Stripe, a price, a sale or a subscription", () => {
  const names = /Stripe|\bUSD\b|\bPlus\b/, sale = /subscri|refund|renew|payment|\bAbos?\b|Zahlung|kündig|erstatt|abonn|paiement|rembours|résili|abbon|pagament|rimbors|disd|suscrip|\bpagos?\b|reembols/i;
  for (const [path, html] of policyDocuments({ plus: false })) for (const words of [names, sale]) assert.doesNotMatch(html.replace(/<meta name="justup-policy-plus"[^>]*>/, ""), words, path);
  for (const locale of POLICY_LOCALES) {
    const copy = policyCopy(locale, false);
    assert.ok(copy["privacy.accounts.access"].includes(copy["privacy.retention.heading"]), `${locale}: the named section exists`);
  }
});

test("every paragraph written for the set without Plus differs from the one with Plus", () => {
  for (const locale of POLICY_LOCALES) for (const key of Object.keys(enWithoutPlus) as (keyof typeof enWithoutPlus)[]) {
    assert.ok(!PLUS_KEYS.has(key), key);
    assert.notEqual(policyCopy(locale, false)[key], policyCopy(locale, true)[key], `${locale}: ${key}`);
  }
  for (const key of PLUS_KEYS) assert.ok(Object.hasOwn(en, key), key);
});

test("with Plus every language states the price and the mails that name a payment", () => {
  for (const locale of POLICY_LOCALES) {
    const copy = policyCopy(locale, true);
    for (const price of ["USD 3", "USD 10"]) assert.ok(copy["usage.billing.prices"].includes(price), `${locale}: ${price}`);
    for (const provider of ["Stripe", "Resend"]) assert.ok(copy["privacy.hosting.email"].includes(provider), `${locale}: ${provider}`);
  }
});

test("one date is written in every language", () => {
  assert.deepEqual(POLICY_LOCALES.map(locale => effectiveDate(locale, "2026-12-22")), ["22 December 2026", "22. Dezember 2026", "22 décembre 2026", "22 dicembre 2026", "22 de diciembre de 2026"]);
  assert.equal(effectiveDate("fr", "2027-01-01"), "1er janvier 2027");
  assert.equal(effectiveDate("fr", "2027-01-21"), "21 janvier 2027");
});

test("paths and escaping are the ones the site uses", () => {
  assert.equal(policyPath("privacy", "en"), "/privacy.html");
  assert.equal(policyPath("usage", "es"), "/usage.es.html");
  assert.equal(escapeHtml('<img src="x"> & \'test\''), "&lt;img src=&quot;x&quot;&gt; &amp; &#39;test&#39;");
});

test("the notices' stylesheet starts with the app's display face and declares it once", () => {
  const css = policyStylesheet();
  assert.ok(css.startsWith(readFileSync(new URL("./styles/display-face.css", import.meta.url), "utf8")));
  assert.equal([...css.matchAll(/font-family: Anton;/g)].length, 1);
  assert.equal([...css.matchAll(/--display:/g)].length, 1);
  assert.match(css, /\.policy-brand/);
});

test("Vite emits all notices, their stylesheet and the app's wordmark and icon only into the public build, using identical development bytes", () => {
  const plugin = policyDocumentsPlugin();
  assert.equal(typeof plugin.configResolved, "function");
  assert.equal(typeof plugin.generateBundle, "function");
  assert.equal(typeof plugin.configureServer, "function");
  const emitted: { type: string; fileName: string; source: string }[] = [];
  const hooks = plugin as unknown as {
    configResolved(config: { build: { ssr: false | string } }): void;
    generateBundle(this: { emitFile(file: typeof emitted[number]): void }): void;
    configureServer(server: { middlewares: { use(middleware: (request: { url: string; method: string }, response: object, next: () => void) => void): void } }): void;
  };
  hooks.configResolved({ build: { ssr: false } });
  hooks.generateBundle.call({ emitFile: file => { emitted.push(file); } });
  const artwork = (name: string) => [`/${name}`, readFileSync(new URL(`./app/${name}`, import.meta.url), "utf8")] as const;
  const files = new Map<string, string>([...policyDocuments(), ["/policies.css", policyStylesheet()], artwork("justup-wordmark.svg"), artwork("justup-icon.svg")]);
  assert.equal(emitted.length, 13);
  assert.deepEqual(new Map(emitted.map(file => [`/${file.fileName}`, file.source])), files);
  hooks.configResolved({ build: { ssr: "src/private-server.ts" } });
  hooks.generateBundle.call({ emitFile: () => { assert.fail("private SSR output must not receive public notices"); } });
  let handler: ((request: { url: string; method: string }, response: object, next: () => void) => void) | undefined;
  hooks.configureServer({ middlewares: { use: middleware => { handler = middleware; } } });
  assert.ok(handler);
  for (const [url, source] of files) {
    for (const method of ["GET", "HEAD"]) {
      const headers = new Map();
      const response = { statusCode: 0, setHeader: (key: string, value: string) => headers.set(key, value), end: (body?: string) => {
        assert.equal(body, method === "HEAD" ? undefined : source);
      } };
      handler({ url: `${url}?review=1`, method }, response, () => assert.fail("known notice should be served"));
      assert.equal(response.statusCode, 200);
      assert.equal(headers.get("Content-Type"), url.endsWith(".svg") ? "image/svg+xml" : `text/${url.endsWith(".css") ? "css" : "html"}; charset=utf-8`);
    }
  }
  let passed = 0;
  for (const request of [{ url: "/privacy.html", method: "POST" }, { url: "/privacy.xx.html", method: "GET" }, { url: "/api/v1/session", method: "GET" }]) handler(request, {}, () => { passed++; });
  assert.equal(passed, 3);
});
