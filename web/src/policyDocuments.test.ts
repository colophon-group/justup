// Public policy delivery contracts; no credentials, APIs, providers or JavaScript required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CONTACT, en, FACTS, OPERATOR, POLICY_DATE, POLICY_LOCALES, POLICY_VERSION, SECTIONS } from "../policies/content.ts";
import { effectiveDate, escapeHtml, POLICY_COPY, policyDocuments, policyPath, policySearchPath, renderPolicy } from "../policies/render.ts";
import { policyDocumentsPlugin, policyStylesheet } from "../policies/vite.ts";
import { translate } from "./i18n/messages.ts";

const placeholders = (text: string) => [...text.matchAll(/\{\{([^}]+)\}\}/g)].map(match => match[1]).sort();

test("every required locale has complete aligned plain-text copy and identical shared facts", () => {
  assert.deepEqual(POLICY_LOCALES, ["en", "de", "fr", "it", "es"]);
  for (const locale of POLICY_LOCALES) {
    const copy = POLICY_COPY[locale];
    assert.deepEqual(Object.keys(copy).sort(), Object.keys(en).sort(), locale);
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      assert.ok(copy[key].trim(), `${locale}: ${key}`);
      assert.deepEqual(placeholders(copy[key]), placeholders(en[key]), `${locale}: ${key} facts`);
      assert.doesNotMatch(copy[key], /<[^>]*>|\bTODO\b/, `${locale}: ${key} must be complete plain text`);
    }
    if (locale !== "en") {
      for (const key of (Object.keys(en) as (keyof typeof en)[]).filter(key => key === "status.body" || /^(privacy|usage)\.\w+\.(?!heading$)/.test(key))) {
        assert.notEqual(copy[key], en[key], `${locale}: ${key} is actually translated`);
      }
    }
  }
  for (const value of Object.values(en)) {
    for (const fact of placeholders(value)) assert.ok(Object.hasOwn(FACTS, fact!), fact);
  }
});

test("ten approved notices carry one version, operator and complete local navigation", () => {
  const documents = policyDocuments();
  assert.equal(documents.size, 10);
  for (const locale of POLICY_LOCALES) {
    for (const kind of ["privacy", "usage"] as const) {
      const html = documents.get(policyPath(kind, locale))!;
      assert.match(html, new RegExp(`<html lang="${locale}">`));
      assert.match(html, /data-policy-status="approved" data-policy-version="[^"]+" data-policy-reviewed="true"/);
      assert.ok(html.includes(`data-policy-version="${POLICY_VERSION}"`));
      assert.ok(html.includes(effectiveDate(locale)));
      if (kind === "privacy") assert.match(html, /data-copy="privacy\.accounts\.acceptance"/);
      assert.match(html, /name="justup-policy-reviewed" content="true"/);
      assert.doesNotMatch(html, /name="robots"/, "The answer's header alone says whether a notice may be indexed");
      assert.match(html, /default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'/);
      assert.ok(html.includes(OPERATOR));
      assert.ok(html.includes("Route d&#39;Oron 5, 1010 Lausanne, Switzerland"));
      assert.equal([...html.matchAll(new RegExp(`href="${policySearchPath(locale)}"`, "g"))].length, 3);
      assert.ok(html.includes(`href="mailto:${CONTACT}"`));
      assert.doesNotMatch(html, /<script|<iframe|<form|\{\{|https?:\/\//i);
      assert.match(html, /<link rel="stylesheet" href="\/policies.css">/);
      assert.ok(html.includes('class="policy-document"'));
      assert.equal([...html.matchAll(/<li><a href="#/g)].length, SECTIONS[kind].length);
      for (const [id, , paragraphs] of SECTIONS[kind]) {
        assert.ok(html.includes(`aria-labelledby="${id}"`), `${locale}: ${kind}: ${id}`);
        assert.ok(html.includes(`href="#${id}"`), `${locale}: ${kind}: section index targets ${id}`);
        for (const key of paragraphs) assert.ok(html.includes(`data-copy="${key}"`), key);
      }
      assert.equal([...html.matchAll(/data-copy=/g)].length, SECTIONS[kind].reduce((sum, [, , paragraphs]) => sum + paragraphs.length, 0));
      for (const language of POLICY_LOCALES) assert.ok(html.includes(`href="${policyPath(kind, language)}" lang="${language}" hreflang="${language}"`));
    }
  }
  assert.equal(policyPath("privacy", "en"), "/privacy.html");
  assert.equal(policyPath("usage", "es"), "/usage.es.html");
  assert.equal(escapeHtml('<img src="x"> & \'test\''), "&lt;img src=&quot;x&quot;&gt; &amp; &#39;test&#39;");
});

test("one date gives the version and the date in every language", () => {
  assert.ok(POLICY_VERSION.startsWith(`${POLICY_DATE}.`));
  const written = (date: string) => POLICY_LOCALES.map(locale => effectiveDate(locale, date));
  assert.deepEqual(written("2026-12-22"), ["22 December 2026", "22. Dezember 2026", "22 décembre 2026", "22 dicembre 2026", "22 de diciembre de 2026"]);
  assert.equal(effectiveDate("fr", "2027-01-01"), "1er janvier 2027");
  assert.equal(effectiveDate("fr", "2027-01-21"), "21 janvier 2027");
});

test("every language names the providers in use and no other company, sale or unfinished product", () => {
  const absent = /OpenAI|Codex|ChatGPT|Google|Apple|Microsoft|LinkedIn|App Store|Managed Payments|Stripe|\bUSD\b|\bPlus\b/;
  const unfinished = /(?<!\p{L})(test|preview|beta|trial|invit\p{L}*|coming soon|Testversion|Vorschau|Einladung\p{L}*|demnächst|essai|aperçu|bientôt|prova|anteprima|prossimamente|prueba|próximamente)(?!\p{L})/iu;
  for (const locale of POLICY_LOCALES) {
    const copy = POLICY_COPY[locale];
    for (const provider of ["Cloudflare", "Hetzner", "Anthropic", "TypeSafe", "Resend"]) assert.ok(copy["privacy.hosting.processors"].includes(provider), `${locale}: ${provider}`);
    for (const [key, value] of Object.entries(copy)) {
      assert.doesNotMatch(value, absent, `${locale}: ${key}`);
      assert.doesNotMatch(value, unfinished, `${locale}: ${key}`);
      assert.doesNotMatch(value, /[[\]]/, `${locale}: ${key} has an editor's note`);
    }
  }
});

test("the German notices say du", () => {
  // At the start of a sentence these words can also mean "it", "they" and "their".
  for (const [key, value] of Object.entries(POLICY_COPY.de)) assert.doesNotMatch(value, /[a-zäöüß,:;] (Sie|Ihnen|Ihre?[mnrs]?)\b/, key);
});

test("the notices use the words of the interface and of their own headings", () => {
  for (const locale of POLICY_LOCALES) {
    const copy = POLICY_COPY[locale];
    for (const [key, words] of [["usage.companies.effects", "Being added"], ["privacy.browser.state", "Reduce motion"], ["privacy.retention.delete", "Settings"]] as const) {
      assert.ok(copy[key].includes(translate(locale, words)), `${locale}: ${key} says "${translate(locale, words)}"`);
    }
    assert.ok(copy["privacy.accounts.access"].includes(copy["privacy.retention.heading"]), `${locale}: the named section exists`);
  }
});

test("the notices' stylesheet starts with the app's display face and declares it once", () => {
  const css = policyStylesheet();
  assert.ok(css.startsWith(readFileSync(new URL("./styles/display-face.css", import.meta.url), "utf8")));
  assert.equal([...css.matchAll(/font-family: Anton;/g)].length, 1);
  assert.equal([...css.matchAll(/--display:/g)].length, 1);
  assert.match(css, /\.policy-brand/);
});

test("Vite emits all notices and their stylesheet only into the public build, using identical development bytes", () => {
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
  const files = new Map<string, string>([...policyDocuments(), ["/policies.css", policyStylesheet()]]);
  assert.equal(emitted.length, 11);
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
      assert.equal(headers.get("Content-Type"), `text/${url.endsWith(".css") ? "css" : "html"}; charset=utf-8`);
    }
  }
  let passed = 0;
  for (const request of [{ url: "/privacy.html", method: "POST" }, { url: "/privacy.xx.html", method: "GET" }, { url: "/api/v1/session", method: "GET" }]) handler(request, {}, () => { passed++; });
  assert.equal(passed, 3);
});
