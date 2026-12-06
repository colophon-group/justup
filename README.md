# Justup

Justup is a job search over fresh postings from company career pages. You describe the job you want in
plain words; Justup turns the text into filters and shows matching postings, newest first. There is no paid
placement, and the company catalogue shows which employers and career pages are covered.

What it does for a job seeker:

- **One search bar per tab.** Write "Senior backend roles in Zurich, or remote from Switzerland. Go
  preferred." and edit the text to refine it. A model interprets the text; the text stays yours.
- **Fresh and direct.** Postings come from crawled company career pages and disappear after 14 days. Age is
  measured from when Justup first saw the posting. Imports that carry a posting-origin review admit only
  listings reviewed as the employer's own vacancy.
- **Newest first, always.** No sponsored listings and no relevance reordering.
- **Visible coverage.** Browse the companies Justup covers, see their career pages, and request a company
  that is missing.
- **Follow companies** and limit a search to them, filter by posting language, and keep track of postings you
  have opened.
- **Five interface languages:** English, German, French, Italian and Spanish.

Justup is in development and has not been released.

## Run it locally

You need Node.js 24 (CI uses 24.22.2) and Python 3.

```sh
npm ci
npm run dev
```

The interface runs at `http://127.0.0.1:5173`. On its own it shows "service unavailable" states, because
the API is served from the same origin in a deployment. To start the API by itself:

```sh
JUSTUP_DB_PATH=/tmp/justup.sqlite JUSTUP_ORIGIN=http://localhost:5173 JUSTUP_ALLOW_LOCAL_HTTP=true \
  node server/main.mjs
curl http://127.0.0.1:8787/api/v1/health
```

The assembled browser suite runs the built interface, the real API and SQLite together on your machine; see
[tests/assembled](tests/assembled/README.md).

## Run the tests

| Command | Covers |
| --- | --- |
| `npm run typecheck` | Strict TypeScript over the web app. |
| `npm run build` | Typecheck, client build and the server-rendering Worker bundle. |
| `npm run test:web` | Web unit tests. |
| `npm run test:server` | Every `server/**/*.test.mjs`. |
| `npm run test:python` | Python importer and tooling tests. |
| `npm run test:deployment` | Worker and artifact checks (run `npm run build` first). |
| `npm run test:browser` | Playwright journeys against the built app (`npx playwright install chromium` once). |
| `npm test` | All of the above. |

A single server file runs with `node --test server/auth.test.mjs`.

## Learn more

- [Product](docs/product.md): what Justup does and how each feature behaves.
- [Architecture](docs/architecture.md): how the code is organised and how a search flows through it.
- [Development](docs/development-process.md): branches, pull requests and CI.
- [Guidebook](docs/README.md): every guide.

## Licence

The code is MIT-licensed; see [LICENSE](LICENSE). Third-party components keep their own licences: npm
dependencies carry theirs, and `server/model-catalogue.json` contains material from OpenAI Codex under the
[Apache License 2.0](server/codex-LICENSE).
