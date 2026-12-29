# Justup

Justup is a job search over fresh postings from company career pages. You describe the job you want in
plain words; Justup turns the text into filters and shows matching postings, newest first. There is no paid
placement, and the company catalogue shows which employers and career pages are covered.

What it does for a job seeker:

- **One search bar per tab.** Write "Senior backend roles in Zurich, or remote from Switzerland. Go
  preferred." and edit the text to refine it. A model interprets the text; the text stays yours.
- **Fresh and direct.** Postings come from crawled company career pages, are refreshed every hour and
  disappear after 14 days. Age is measured from when the posting was first seen. The crawler's registry
  decides which boards are sources; Justup does not check where a posting comes from.
- **Newest first, always.** No sponsored listings and no relevance reordering.
- **Visible coverage.** Browse the companies Justup covers, see their career pages, and request a company
  that is missing.
- **Follow companies** and limit a search to them, filter by posting language, and keep track of postings you
  have opened.
- **Five interface languages:** English, German, French, Italian and Spanish.

Justup is in development and has not been released.

## Run it locally

You need Node.js 24 (CI uses 24.24.0) and Git. From a fresh clone:

```sh
npm ci
npm run seed:local
npm run local
```

Open `http://127.0.0.1:5173`. `npm run local` starts the API on `127.0.0.1:8787`, the queue runner and the
Vite dev server, which forwards `/api/v1` to the API. Ctrl-C stops all three.

To run a second checkout beside the first, set `JUSTUP_LOCAL_PORT` (site) and `JUSTUP_LOCAL_API_PORT` (API) to free
ports for both `npm run seed:local` and `npm run local`. Browsers share cookies between ports of one address, so open
the second site in another browser profile.

`npm run seed:local` replaces the local store in `.justup/local/` (ignored by Git) and prints the accounts.
Run it again to start over; stop `npm run local` first. The store holds invented data only:

- 600 postings first seen over the last 14 days, in nine countries, with salaries in CHF, EUR, GBP, SEK
  and USD. Posting links point to `example.test` hosts.
- 36 companies: 30 imported, and 6 requested by the `plus` account. Two of the six are monitored and in the
  catalogue; only `plus` sees the other four, as "Being added".
- One published Hiring Wire edition, and two weeks of report history per imported company in the API's
  company reports. The report page shows no history section. Career-page links point to `example.com`
  hosts.

To sign in, enter one of these addresses and then the code that `npm run local` prints in its terminal. Any
other address creates a new account the same way. Plus is not on sale in the local run, so free access has no end. To see
accounts whose free week is over, start with an opening date that has passed:
`JUSTUP_LOCAL_PLUS_OPENED_AT=2026-01-01T00:00:00Z npm run local`. The local store keeps the date until the next seed.

| Account | Access |
| --- | --- |
| (not signed in) | Visitor: postings older than 48 hours. |
| `free-period-ended@example.test` | Free week over once an opening date is set; full access without one. |
| `free-week@example.test` | Free week active, or full access without an end; one saved search. |
| `plus@example.test` | Paid access active; one saved search and six company requests. |

What is fake in a local run:

- **Model.** A fixed interpreter answers searches. It recognises a role (engineer, designer, data,
  product, nurse, accountant, sales, marketing, support, logistics), countries and their main cities,
  and "remote"; any other text searches for engineers. "mentioning …" adds an AI filter condition, which the
  fake JEV client accepts when a description contains its words. A requested company resolves to the typed
  name.
- **Email.** Sign-in and deletion codes are printed in the `npm run local` output instead of being sent.
- **Person check.** Signing in runs Cloudflare Turnstile with its public test key, which lets everyone through. The
  browser loads its script from Cloudflare, so signing in needs a network connection.
- **Payments.** Billing is off; the `plus` account's paid month is recorded directly in the access ledger.
- **Notices.** The Privacy and Usage notices are treated as reviewed so that sign-in works.

No key is read in local mode. The seeded postings pause one day after seeding and the Hiring Wire edition
expires on the Monday after its week; run `npm run seed:local` again to refresh both.

The assembled browser suite runs the built interface, the real API and SQLite together on your machine; see
[tests/assembled](tests/assembled/README.md).

## Run the tests

| Command | Covers |
| --- | --- |
| `npm run typecheck` | Strict TypeScript over the web app. |
| `npm run build` | Typecheck, client build and the server-rendering Worker bundle. |
| `npm run test:web` | Web unit tests. |
| `npm run test:node -- <files>` | The named Node test files. |
| `npm run test:server` | Every `server/**/*.test.mjs`. |
| `npm run test:deployment` | Worker and artifact checks (run `npm run build` first). |
| `npm run test:browser` | Playwright journeys against the built app (`npx playwright install chromium` once). |
| `npm test` | All of the above. |

A single server file runs with `npm run test:node -- server/auth.test.mjs`. These commands refuse every connection to another machine
([tests stay local](docs/development-process.md#tests-stay-local)); a plain `node --test` does not.

## Learn more

- [Product](docs/product.md): what Justup does and how each feature behaves.
- [Architecture](docs/architecture.md): how the code is organised and how a search flows through it.
- [Development](docs/development-process.md): branches, pull requests and CI.
- [Guidebook](docs/README.md): every guide.

## Licence

The code is MIT-licensed; see [LICENSE](LICENSE). Third-party components keep their own licences: npm
dependencies carry theirs, the table of places in `server/data/places.tsv` is GeoNames data under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), and the built site serves the notices of its bundled packages, data and font as
`/licenses.txt`. The display face `web/public/fonts/anton-latin.woff2` is a subset of
Anton by The Anton Project Authors under the [SIL Open Font License 1.1](web/public/fonts/OFL.txt).
