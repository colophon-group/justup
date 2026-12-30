---
summary: Develop, build and verify the typed Justup browser application.
read_when: Changing the interface, connecting the API or checking compiled frontend assets.
---

# Justup web application

The browser application uses React and strict TypeScript, built by Vite. Its source lives in `src/`; `policies/` contains aligned approved Privacy and Terms notices and their static generator; `public/` contains local assets such as policy CSS and the display face. Generated `dist/` public assets and the private `worker-dist/` bundle are ignored by Git. The application calls the authoritative same-origin `/api/v1` service for account access, accepted searches, job evidence and company requests.

## Develop and build

Use Node 24.24.0, then run from the repository root:

```sh
npm ci
npm run dev
```

Vite serves the development application on `http://127.0.0.1:5173` and forwards `/api/v1` to the API on `http://127.0.0.1:8787`. `npm run local` starts that API with seeded data ([run it locally](../README.md#run-it-locally)). Without an API, the application reports that the service is unavailable. Do not put credentials in frontend source, public files or Vite environment variables. The deployed edge boundary forwards API requests; local API routing must use the same session, Origin and CSRF contract.

Build and inspect the compiled application:

```sh
npm run build
npm run preview
```

The production build runs TypeScript checking, emits hashed client assets and ten static notices into `web/dist`, and bundles shared public server rendering plus the HTTP boundary into `web/worker-dist/worker.mjs`. The preview server uses `http://127.0.0.1:4173`. The client build also writes `licenses.txt`: the licence texts of the npm packages in the bundle, then [bundled-data.txt](licenses/bundled-data.txt) for data and the font. Add a notice there when bundling new data.

The Worker bundle inlines every dynamic `import()` it can reach. Data that only the browser needs, such as the language catalogue and the country boundaries, stays out of it when the code returns on `import.meta.env.SSR` before the `import()`. `deploy/frontend/build-output.test.mjs` checks both modules; add a new lazy data module there.

Files under `/assets/` are named by their content, and browsers keep them for a year. Every other file, including the display face, is revalidated on each load.

## Find the implementation

| Area | Location |
| --- | --- |
| Session bootstrap, application layout and routes | `src/app/` |
| Validated public models, JSON/SSE transport and bounded task polling | `src/api/` |
| Search text, saved tabs, proposals, results and typing hints | `src/features/search/` |
| Posting-language dialog, its order and search, and the language catalogue | `src/features/search/PostingLanguages.tsx`, `postingLanguageList.ts` and [catalogue provenance](src/features/search/languages.md) |
| Settings, sign-in, logout and code-confirmed deletion | `src/features/account/` |
| Company catalogue, source reports and identity requests | `src/features/companies/` |
| Hiring footprint globe controls, projection and local geography | `src/features/companies/CompanyGlobe.tsx`, `globe.ts` and [geography provenance](src/features/companies/geography.md) |
| Interface copy in English, German, French, Italian and Spanish | `src/i18n/messages.ts`; see [interface copy](#interface-copy) |
| Dialog, confirmation message, company mark, measured viewport reveal behavior and [release check](#open-pages-and-releases) | `src/shared/` |
| Coral, cream and ink tokens and component styling | `src/styles/` |
| Public documents readable without JavaScript | `src/public/` shared App rendering; `policies/` generated notices and their `policies.css` |

Display headings, in the app and the policy notices, take the faces and font stack of [display-face.css](src/styles/display-face.css): [Anton](public/fonts/anton-latin.woff2) (SIL Open Font License 1.1, [licence text](public/fonts/OFL.txt)), served from the application's own origin and preloaded by the HTML template and the policy notices. The file is subset to Basic Latin, Latin-1 and Latin Extended-A plus the punctuation the copy uses (en and em dashes, curly quotes and low quotes, single guillemets, bullet, ellipsis, minus sign) and the euro sign; other characters fall back per glyph to the next face in `--display`, as the large `↗` on a pending company report does. Until Anton has loaded, a local face stands in, rescaled with `size-adjust` and ascent and descent overrides to Anton's heading widths and vertical metrics: Impact, else Arial Black, on desktop systems; Helvetica Neue Condensed Black or Condensed Bold, else Arial Bold, on iOS; Roboto Bold on Android; Liberation Sans Bold, metric-compatible with Arial Bold, on Linux. A browser with none of these faces, or one that ignores the override descriptors, paints its generic sans-serif at its own size until the swap, so a heading can reflow when Anton arrives.

The shared masthead positions the [wordmark](src/app/justup-wordmark.svg) over a [continuous ray field](src/styles/masthead-rays.svg). The browser tab uses a square [sunrise icon](src/app/justup-icon.svg) linked by the shared HTML template. The policy notices show the same two files, which `policies/vite.ts` serves as `/justup-wordmark.svg` and `/justup-icon.svg`.

Account, query, draft and request state remains in memory or on the server, never in application localStorage. localStorage holds two fixed flags: Reduce motion, and `justup.signed-in-before`, set by any signed-in session while Plus is on sale, removed when it is not, kept on sign-out and removed when the account is deleted, at the latest with the next signed-out session (`signedInBefore.ts`). A session change cancels old operations and clears private view state. Network data is validated before rendering; React renders text without raw HTML insertion. Company evidence is displayed without inferring headquarters, missing pay, monitoring dates or hiring history.

Successful account changes notify other tabs through a fixed, identity-free invalidation signal. Pages revalidate the authoritative session on that signal, visibility/page restoration and known server-relative session, visitor or access deadlines. Pages also revalidate when the browser reports that the network returned. Until a read succeeds, private requests are aborted and blocked and the retained private interface cannot be used. It stays visible, so a reader who returns without a connection keeps their results. It is hidden, with the account's initials, when another tab signalled an account change, when this tab's own sign-in is unconfirmed, when the server refused the result stream for lack of authority, when the browser restored the page from history, and from the moment the session, visitor or access deadline passes, also while no check can succeed. Native dialog layers close during that barrier while preserving their logical open state, so Settings can reopen after same-owner confirmation; an entered code is cleared while the code step stays open. A failed read keeps the barrier closed, replaces “Live edition” with “Service unavailable” and keeps Reconnect in view. The existing owned visitor clear/deletion renewal keeps its editor editable while writes remain blocked, including after a failed renewal; its transition-aware hydration owns draft/conflict reconciliation. An external ownership signal still forces full quarantine and cannot be overridden by that local renewal. Confirmation of the same owner preserves unsent text, focus and reading position; changed owners clear private state, and changed access reloads result rows. A storage-restricted browser still revalidates on resume; the fallback storage hint, when available, contains only a fixed invalidation value and is immediately removed. When an action is refused because the session expired, or a check finds that its deadline has passed, the page reads the session again and then opens sign-in with "Your session expired. Sign in again." A sign-out in another tab opens nothing, and logging out of a session that is already over counts as signed out. If the deadline passes while the server's answer travels, the page reads the session once more after the remaining server time. No deadline check invokes search interpretation or continuously polls authentication.

When visitor search is enabled, signed-out searches use the separate cookie-bound `/visitor/` routes. The server advertises the visitor deadline; its current default is 24 hours. Account routes remain private. Saved tabs, selected search, unsent drafts, viewed positions and recovered drafts come from the server workspace. One revision-checked writer saves edits; a conflict keeps the local text visible until the reader chooses which copy to keep. A search deleted elsewhere cannot be recreated by retrying an old draft write.

Before sending the sign-in code, the application saves the latest visitor draft. If that save is refused, the sign-in continues and the account's workspace opens with the unsaved edits. After a successful account handoff it reloads the server's merged workspace, without reinterpreting the query. A lost reply triggers a session read rather than sending the code again. Recovered drafts require an explicit use or discard action. Clicking an employer posting marks it viewed while preserving native link navigation; opening the company report does not. Hidden-match counts retain the server's exact, lower-bound, pending or unavailable status.

A control that goes away when it is pressed names the neighbour that takes the focus (`useFocusAfterRemoval`), so keyboard and screen reader users stay where they were. Reconnect and the posting languages' Try again stay in place with `aria-disabled` while they work. After sign-in the control that opened it takes the focus, or the account button if that control is gone. Going back to the results, or with the browser's Back to the catalogue, returns to the scroll position and the control that was focused there (`useRoute.ts`); any other page change gives the focus to the page. A closed dialog returns the focus to the control that opened it, also after a session check has closed and reopened it (`Dialog.tsx`).

After an acknowledged search deletion, the writer prunes that search from its saved baselines and reads the canonical workspace revision. Visitor access renews first because deleting the last private search can retire its owner. If renewal fails, newer typing stays visible and private writes remain blocked; Retry saving resumes that renewal. When a deletion ends without an answer, the next search list decides: a search it lacks was deleted and is dropped before anything is saved. Text written since the deletion stays for the conflict review instead. Retry saving and pressing delete again read that list first, after renewing visitor access, and a `404` counts as deleted. Results of the selected search are not requested or streamed until the deletion is settled. A session check that is the first to find the visitor retired, also one after a failed check, keeps the text and reads the workspace again, unless the visitor's deadline has passed, another tab signalled an account change or the browser restored the page from history since the last successful check, or the new session has an account or a visitor. The first visitor request refused in this state starts such a check, and a second one before the workspace could be read ends the session. A request whose lapsed token could not be renewed because the visitor is gone starts a check too. Concurrent edits still require explicit conflict review. Lost-create recovery keeps only its original request's unchanged draft out of background saves, while preserving newer text and active selection.

Sign-in has two steps in one dialog: the email address, then the code sent to it. The first step shows when `authentication.codesEnabled` is true and the same-origin policy URLs and version are reviewed. Its request carries `acceptance:{usageVersion,locale,adultAndCapable:true}` with the version and language of the notices shown beside the button; the sentence there supplies the affirmative action, with no date of birth or extra checkbox. A new code repeats that acceptance only while its version is current; otherwise the dialog returns to the email step, where the current notices are. The dialog never says whether an address has an account. The visitor's draft is saved before the code is sent back. A wrong code stays in the field and does not revoke a session. A lost reply is recovered by reading the session, never by sending the code again: a matching account address and a changed account or session identity establish the local handoff and notify other tabs. Deletion works the same way with its own code; the entered code stays for a retry while billing is being stopped. Closing a dialog cancels its request, so a late reply cannot change another account's interface, and keeps the code step. A reload resumes the step from `authentication.pendingCode`; `SignInDialog` marks the history entry, not the URL, to reopen itself.

Changing the account's email address runs in `ChangeAddressDialog` from Settings (hidden while a deletion is under way or during the 14-day undo window, when Settings shows only the change and undo dates without naming the previous address). It sends a verification code to the new address (with Turnstile when required), updates the session in place on confirmation, and notes Stripe's separate receipt address when `hasStripeCustomer` is true. During the 14-day window, signing in with the previous address shows the undo prompt inside `SignInDialog` (`409 address_changed`, including closing dates when closed) and posts the same verified code to `/auth/address-undo` when confirmed; signing in with the present address of a closed account (`409 account_closed`) shows the scheduled deletion date without creating a session. Deleting within the 14 days defaults to a code sent to the previous address for immediate deletion, with a secondary path to close the account using a code sent to the present address.

The result refresh action reads the accepted search revision without submitting the current text for interpretation. Unsent edits remain in the search bar. A same-owner session reconciliation resumes only the selected search’s already-recorded task through GET polling after workspace reconciliation; it does not resubmit or reinterpret the query. Search warnings can offer an editable company-request lead. Opening it sends no request; only form submission starts discovery. Unverified imported results are cleared and paused with the source reason and a manual retry, rather than reported as a completed empty search.

Company requests use stable request keys and server task identities. A network interruption or polling timeout can resume the same pending work. Text typed on the request form stays in the page's memory with the account it was typed under. After an expired session it returns when the same account signs in; text typed signed out goes to the account that signs in, here or in another tab. A sign-out, another account and a new visitor end it. Clarification and exact candidate confirmation remain explicit; a recorded identity never claims that career-page collection has started.

## Open pages and releases

`src/shared/release.ts` decides when an open page offers to reload, and `src/shared/ReleaseNotice.tsx` shows the offer. The page knows its commit from `justup-source` in its document, and the API names its own in `X-Justup-Release`. The offer appears when a request or file fails and the site serves another commit at `/__release/version`. A request fails when an answer of another commit cannot be read, or that commit refuses the request as `invalid_input`; a file fails when it is loaded on first use and missing. A failure ends when the same request is read or the same file loads. Different commits alone show nothing. A local page has no commit and never offers a reload.

The site is asked at most once a minute, by a failure or by the next answer while one stands, so an offer can come up to a minute after the site changed, and later on a page that asks for nothing.

| Situation | What an open page shows |
|---|---|
| The API is deployed first | The ordinary error. A reload would return the same page, so none is offered until the site follows. |
| The site is deployed first | A missing file brings the offer. |
| Both are rolled back | The same as a deployment: the older commit is another commit. |

The notice stays in view at the top of the page, except on screens up to 500 px high, and at the foot of an open dialog; scrolling stops short of it. The page never reloads by itself. "Reload" first saves the drafts and the marks of opened positions, for at most five seconds. If the stored copy still lacks a text, or a company lead has no answer yet, the notice shows the text in a read-only field, which also works while the page behind it cannot be used. It only mentions choices and marks that are not saved, and text that may belong to another reader. The marks of a signed-out reader without a draft or search have nowhere to be stored and do not hold the reload. A second press reloads. Once everything is saved, the first offer returns.

## Interface copy

`src/i18n/messages.ts` holds every interface string: the English text is the key, followed by its German,
French, Italian and Spanish translations. German, Italian and Spanish address the reader informally; French
uses "vous". Where the approved design has a string, German, French and Spanish use the design's translation.
`src/i18n/mockup-translations.json` is the design's translation table, generated from its `i18n.js` by
`node scripts/mockup-translations.mjs <i18n.js>`. `src/i18n/messages.test.ts` checks that:

- every string has non-empty German, French, Italian and Spanish translations;
- every string appears as a whole quoted literal in the source of the web application, the server or the edge Worker
  (tests do not count; a short string that some unrelated code also quotes passes);
- no French string contains the word tu, te, toi, ton, ta or tes, or t’ before a letter; has a word before a
  hyphenated pronoun (-le, -la, -les, -moi, -toi, -nous, -en, -y) that does not end in -ez; or opens a sentence or
  clause with one of the singular imperatives the catalogue used before it moved to "vous" (the list is in the
  test, so a tu-imperative outside it and without a pronoun is not caught);
- every German, French and Spanish translation the design covers equals the design's, apart from the departures
  listed in the test with their reasons. The test's lookup is a subset of the design's translator: normalised
  quotes and spaces, the later row for a repeated key, upper-casing for all-caps keys, and leading + ✓ ←,
  trailing ↗ ↑ ↵ + and " · " joins. Strings that only the translator's other patterns (counts, dates, relative
  times, "Follow <name>" and similar) translate are not checked.

## Verify behavior

```sh
npm run typecheck
npm run test:web
npm test
```

Pure API/state contracts use the Node test runner. Playwright journeys exercise compiled assets, including malformed responses, failed edits, task resumption, stale revisions/accounts, confirmed deletion, company requests and source links. Both lists measure the actual next slot before revealing a row, with a 450 ms cadence after initial visible content. Backgrounding or scrolling away stops consumption; reduced motion removes animation while retaining pacing.

Browser fixtures are outside `web/` and are not included in public assets. Suites that run against a deployed URL are excluded from default runs and CI and retain no credentials, traces, media or automatic error context.

## Product and service state

The browser consumes the same-origin `/api/v1` account and search API through the [validated API client](src/api/client.ts). The same application serves visitors and signed-in accounts. Session capabilities govern search interpretation and company-request submission; reviewed policy metadata and explicit authentication availability govern account forms. Settings show the server's access description, with a neutral fallback when none is supplied. `plusOnSale` in the session decides whether prices, plans and links to them show; `capabilities.billing` only whether a Stripe action can run now. Billing availability never implies that a payment or subscription has occurred.

The top bar holds the navigation, the edition date (the reader's own day, long form, upper-cased, in the interface language; hidden below 1000px), a Sign in button for visitors and the settings button. Server-rendered pages carry the UTC day and switch to the reader's day after hydration. Signed in, the settings button shows the first two characters of the account name (the local part of the email address) and a plan badge from the session's access kind: Plus for paid, cancelled or past-due access; no badge for free full access without an end; Free week during an active free period, or Welcome month when that period is the legacy welcome month; Free otherwise. While Plus is not on sale only the Plus badge shows. Below 720px it shows the gear and initials only. The footer holds the Privacy and Terms links.

Company pages display only reported facts. Their compact career-page list reads the public report’s approved source links; raw legacy source URLs do not qualify. Each link shows its last recorded check only when supplied. Missing report evidence does not suppress the company identity, and a failed report read can be retried separately. The same report supplies fresh role, salary, experience and workplace samples to public HTML and browser navigation. Compact cream sections state the listing sample and discovery window, distinguish labelled and unlabelled roles, and retain reported, unreported and incomplete salary evidence. Pay groups preserve currency, pay period, group sample size and one-sided bounds; unknown aggregate bounds never become a numeric range. Experience panels show reported bounds in years. Workplace modes are distinct per listing, and a listing can contribute to several modes. Both panels show the labelled and unlabelled portions of the same sample. Empty or unavailable numerical sections are omitted.

The interface supports English (`en`), German (`de`), French (`fr`), Italian (`it`) and Spanish (`es`). The pure `src/i18n/locales.ts` resolver checks browser languages in order, normalizes regional tags to a supported base language, and falls back to English. Settings can save an account override through the owner-bound `/preferences` compare-and-set API; browser/default (`null`) follows browser settings. The accepted account language stays visible during same-owner reloads or a revision conflict; responses from a previous account cannot replace it. English dates use British order (en-GB, "6 December 2026") across the product, through `formattingLocale()` in the same module. Changing the interface never rewrites a query, accepted configuration, stored title or employer text, and never submits an interpretation request.

A manual visitor override uses only the presentation cookie `justup_interface_locale` (`Path=/`, `SameSite=Lax`, `Secure` on HTTPS, one-year maximum age); browser/default removes it. No automatic detection writes this cookie or creates a visitor record. A signed-in account's own choice, including "Browser preference", wins over the visitor's. An account that has never had a choice (preferences revision 0) takes over the visitor's: the page keeps that language and saves it once. A language address alone is not a choice. Public HTML uses a URL-owned language where explicitly selected; a hydration seed only stabilizes the first render before account/browser resolution.

The footer's Privacy and Terms links select the matching static documents: `/privacy.html` and `/usage.html` for English, or `/privacy.{locale}.html` and `/usage.{locale}.html` for the other four languages. Its Licences link opens `/licenses.txt`, the same file in every language. Authentication separately requires the server’s reviewed policy metadata to match the current interface language, canonical same-origin paths, version and exact reviewed locale. An explicit approved fallback uses the server’s reviewed URLs and identifies their language before sign-in. Missing, invalid or mismatched approval never enables account access. Locale changes refresh session policy metadata; successful rendering never approves a document.

The typing examples are decorative and never become input values or submit searches. Posting-language selection uses the real visitor/account catalogue and revision-checked search API; see [reading preferences](../docs/reading-preferences.md). Authenticated follows and per-search followed-company filtering use the owner/revision-bound reading-state routes; there are no subscription controls in the interface. Live result streaming is capability-gated and uses the accepted active revision, with reader-stable reconciliation and bounded reconnect; see [live results](../docs/live-results.md). The explicit results action remains recovery for the accepted revision without a model call.

Hiring Wire reads published weekly editions from the public API. The cream strip keeps moving past pointer hover and click; keyboard reading and reduced motion provide static access to the original links. Visual repeats are not additional keyboard or screen-reader content. An expired, malformed or unavailable edition is hidden while its reserved space stays stable. There are no sample headlines or inferred history.

The access notice distinguishes exact positive counts, lower bounds (including zero), pending counts and unavailable counts. An exact zero produces no notice. Hidden metadata refresh is bounded and preserves the visible result list; see [visitor search](../docs/visitor-search.md#confirmed-hidden-matches). Signing in preserves the search and lets the reader review account access; only the session entitlement authorizes newer listings. The compressed-paper illustration contains no restricted job data.

`/privacy.html` and `/usage.html`, plus `.de.html`, `.fr.html`, `.it.html` and `.es.html` variants, are static notices generated from `policies/`. `POLICY_DATE` in `policies/content.ts` is the day they take effect. It is set when their text is approved, to the day a site first shows them, also one whose search and sign-in are closed; a changed text gets a new date. The version, the status and the date in every language derive from it. While it is `null` the notices are drafts, and the release build refuses them. Numbers in the text are shared `FACTS`; `server/policy-facts.test.mjs` compares them with the server's limits. There are two sets, with Plus and Stripe and without; every test runs over both. `PLUS` in the same file says which one a build carries. Each page names its set in `justup-policy-plus`, and the API starts only when that matches its Stripe connection. Development and public client builds use the same generator; private SSR bundles receive no policy assets. The notices do not enable sign-in or providers by themselves; see [processing admission](../docs/processing-admission.md).

Public landing, catalogue and company reports use `/`, `/companies` and `/companies/:id`, with `/de/`, `/fr/`, `/it/` and `/es/` variants. The default server locale seeds matching hydration; explicit language prefixes remain authoritative and default entries resolve account or browser preferences after hydration. Public catalogue pages share bounded server continuation with the client’s paced infinite reveal. HTTP rendering and browser navigation share title, description, canonical and language-link derivation from public route and decoded company facts. Navigation resets stale metadata, distinguishes a missing company from an unavailable source, and moves focus to the main content when the page changes; the private company-request workflow retains its own prefill input focus. Client query/fragment, owned search, request and account-dialog surfaces set noindex without copying their private content into metadata; response-level noindex protection still applies to every route.
