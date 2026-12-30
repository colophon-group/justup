---
summary: What Justup does for a job seeker and how each feature behaves.
read_when: You want to understand the product before changing a feature.
---

# Product

Justup is a job search over postings collected from company career pages. Its promise is **fresh jobs, no
paid placement, visible coverage**. The interface is available in English, German, French, Italian and
Spanish. One file holds the [address of the site](../deploy/frontend/README.md#address).

## Rules every result follows

- **Direct sources.** Every result links to the original posting on the careers page or applicant tracking
  system that the job data source crawls for that company. The crawler's registry decides which boards are
  sources. Justup admits every posting the crawler provides that is active, has content, is not
  `tdm_reserved` and is inside the window, and does not check where a posting comes from
  ([sources](job-data.md#sources)).
- **Fourteen days.** Publication time is when the job data source first observed the posting. A posting is
  eligible for 14 days from then, while the hourly ingest still finds it open. Re-crawls, edits and URL changes
  do not reset the clock. When the last change that a successful ingest read is 3 hours old,
  search shows when the listings were updated and calls nothing live or new. At 24 hours results pause ([freshness](job-data.md#freshness)).
- **Newest first.** Results are always ordered by publication time, newest first, with the posting ID as
  tie-breaker. Relevance, preferences and model output never reorder them, and there is no other sort.
- **Unknown stays unknown.** Missing salary, seniority or location is shown as missing, never guessed.

## Search workspace

The main screen is a set of search tabs. Each tab has one natural-language search field, a compact options
line (posting languages and "Followed only") and a list of results.

- **Submitting a search.** The text goes to a model ([search interpretation](models.md)), which returns a
  validated configuration of filters, a short tab title and an internal description. Every requirement is
  accounted for as a filter, a residual condition for the AI filter ([matching](matching.md)), a nonbinding
  preference, or unsatisfied with a reason that the interface shows as a warning. A partial interpretation
  needs explicit confirmation; it is never applied silently.
- **Refining.** The user edits the text and submits again. The model receives the previous configuration and
  both texts and returns the new configuration. Removing a requirement from the text removes its filter.
  A failed or late interpretation leaves the last accepted search and its results in place.
- **Tabs.** Each tab keeps its text, unsent draft, title, configuration and position. Drafts are saved on the
  server with revision checks, so two browser tabs cannot overwrite each other silently. "+ New search" opens
  one unsaved tab titled "New search", listed after the saved searches; pressing it again returns to that tab.
  The unsaved tab keeps its draft while other tabs are open, and submitting turns it into the saved search in the
  same place. A search has the tab title "Saved search" until its first interpretation is accepted. "×" on any tab asks for confirmation, then removes it and selects and focuses the neighbouring tab.
  The first search of an empty workspace has no tab list.
- **Results.** Rows show structured facts (title, company, locations, workplace, employment type, posting
  language, seniority, salary when reported) and age. Rows do not expand; opening one goes to the employer
  and marks the posting as viewed, across searches, company pages and sessions.
- **Scrolling.** Older matches are revealed one row at a time as the reader scrolls
  ([motion](motion-design.md)). "Looking for more matches" and "No more matches in the last 14 days" are
  distinct states.
- **Empty results.** The end of an empty feed says what to do next: change the search or ask for a company;
  with "Followed only" on, follow a first company, or turn the limit off.
- **Live arrivals.** While a search is open, new matching postings arrive over Server-Sent Events and are
  inserted without moving the row being read ([live results](live-results.md)).

## Signed-out visitors

A visitor can search without an account ([visitor search](visitor-search.md)). Visitor state is tied to a
cookie and lasts 24 hours. Visitors see postings between 48 hours and 14 days old; the newest 48 hours are
hidden, with a confirmed count of hidden matches where one is known. Signing in carries the visitor's
searches, drafts and viewed postings into the account.

## Accounts and access

- People sign in with an email address and a one-time code sent to it ([accounts](auth.md)). On a browser that
  has not signed in with the address, a check that a person is asking comes first; most readers do not see it.
  The first sign-in creates the account. Sessions last 30 days. A short message confirms the sign-in.
- The free week starts with the account, once per address ([rules](account-billing.md#the-free-week)).
- The session says whether Plus is on sale (`plusOnSale`). While it is, the interface shows prices, plans and the
  way to them. While it is not, nobody without a subscription (`hasSubscription`: Plus, or one whose payment failed
  or is being checked) sees a price, a plan, a plan badge, the free week as an offer or
  a link to the Membership page; free full access without an end is shown as "You have full access.", and an
  account without full access reads that it sees matches 48 hours after they are first found. A browser in which
  somebody has signed in before is not offered a free week again.
- Paid access uses Stripe's hosted Checkout ([billing](account-billing.md)), with `weekly` and `monthly`
  plans. Billing is off by default.
- Deleting an account removes its searches, drafts, follows, requests and billing records.
- **Membership** (`/#membership`): what Plus gives, and the plans, "USD 3 /week" and "USD 10 /month"
  (amounts in `web/src/features/account/membership.ts`). Signed out, it offers the free week, which asks to
  sign in. During a free week, welcome month or Plus it shows that access with its end or renewal date when
  the session carries one. While the server can bill (`capabilities.billing`) the page has one main button:
  without Plus, "Continue with Plus ↗" (sign-in when signed out, else a hosted Stripe Checkout for the chosen
  plan, after accepting the current Terms on this page if the account has not yet); with a subscription, "Manage plan ↗", the hosted Stripe billing portal for the card and invoices. With Plus the
  page also shows the reader's plan and price, and "Cancel renewal", which a dialog confirms, or "Resume renewal"
  after a cancellation. The plan itself cannot be changed. When a payment failed and no paid period runs
  (`past_due`, or `paymentDue` in a free period), it says so and offers "Manage plan ↗", which then opens the
  unpaid invoice's own Stripe page, where the reader pays with another card, and "Cancel renewal", which ends the
  subscription at once. While the payment of an existing subscription is being checked (`pending` with
  `subscribed`), it says so and offers "Manage plan ↗" and "Cancel renewal" instead of the plans; Settings then
  says "Manage plan ↗" too. An account that is being deleted (`pending` without it) gets no button. "Cancel
  renewal" stays while the server cannot bill (`capabilities.cancelRenewal`). The page waits for the server's operation and follows its URL. Coming
  back from Stripe, it says "Payment status is being checked." while the server checks; access changes only
  when the server records the payment. While no Stripe action can run there is no button and no message
  about it. While Plus is not on sale the page is for subscribers, without plans, and for a payment being
  checked on return from Stripe; everyone else is taken to the search page with Settings open. The access notice in the results ("See Plus plans ↗", "Explore Plus ↗", or
  "Manage plan ↗" when a renewal payment failed)
  and Settings link here.
- **Settings** (the top bar's settings button) has three sections. Account: sign in, or the account's name and
  email address with Log out and Delete account, which is confirmed with a code sent by email. Your access: the plan the session carries, with a date only when the server
  sends one (signed out; free full access without an end; free week or welcome month with its end; Justup Plus with its renewal or end; free
  period ended, or paid access ended when a subscription was the last grant to end; otherwise the
  server's own access description), and "Explore Plus ↗" (or "Manage plan ↗" with a subscription) to the membership
  page; while Plus is not on sale only subscribers have the link. Language & display: interface language (browser preference or one of the
  five; on a language address such as `/de/` it shows that language), and Reduce motion. Links to the privacy notice and terms sit at its foot.

## Companies

- **Catalogue** (`/companies`): searchable list of companies, each with its status and a note under it.
  Public, server rendered, and paged. Besides All companies, the reader can switch to the companies they
  follow or have requested; these views read again when a follow or request is added, and an unfollowed
  company leaves the Followed view at once. Signed out, both views are empty and Follow asks to sign in.
  Follow and Prioritize pressed signed out are carried out once after that sign-in, for that company, and a
  short message says so. Closing the dialog, leaving the page or signing in to another account drops them.
  The company count and the "monitoring" figure appear once the whole list is loaded; a partial list shows
  neither. A company that is being set up offers "Prioritize ↑": with full access it records a priority
  request (which also follows the company), without it opens the membership page, and signed out it asks to
  sign in.
- **Company report** (`/companies/:id`): identity, approved career-page links with their last check
  ([source coverage](source-coverage.md)), current role, salary, experience and workplace samples from fresh
  postings, and historical activity where the source history supports it
  ([company reports](company-hiring-reports.md)). The report includes a globe of hiring locations. While a
  company has no report yet, its page offers priority as the catalogue does.
- **Follow** a company from the catalogue or its report, and limit any search to followed companies
  ([reading preferences](reading-preferences.md)).
- **Request a company.** The user names a company; known companies resolve immediately, unknown ones go
  through a model-assisted identity lookup and the user confirms or rejects the candidate. A company the
  catalogue already has is not requested: its page opens, or its priority is requested while it is being set up.
  While sign-in is closed, the page says so above the form and takes no text from a signed-out reader; a pause of
  the sign-in codes alone does not close the form.
  An accepted company the catalogue does not have is "Being added": only the people who requested it see it, in their
  Requested and Followed views, their requests and its page. It is in no public list, search, filter, report or
  Hiring Wire edition, and for everyone else its address is "Page not found". Someone who requests the same
  company joins the request and is not told of an earlier one. The company joins the catalogue for everyone
  when monitoring of its career pages is first recorded, under the name and website the operator reviewed ([company requests](../scripts/company-requests/README.md)).
  A confirmed request is deleted under "Your company requests" on the request page, after a question that says
  what stays. Deleting a request or an account removes the request. While the company is being added, the
  requester then no longer sees or follows it, and it goes with its last request. A company in the catalogue
  stays, and so does the requester's follow of it.

## Hiring Wire

A strip under the masthead shows a weekly tape of company hiring changes, with the week it is about, when a published
edition exists ([Hiring Wire](hiring-wire.md)).

## Public pages and policies

The landing page, catalogue and company reports are server rendered per language (`/`, `/de/`, `/fr/`,
`/it/`, `/es/`). Privacy and Terms notices are static pages in all five languages
([web app](../web/README.md)). Sign-in and private processing stay closed until the served notices
are configured as reviewed ([processing admission](processing-admission.md)).

## Job data

Justup has no crawler. Every hour `server/ingest.mjs` copies the Jobseek crawler's public postings from the
last 14 days into SQLite, with no manual step ([job data](job-data.md)).

## Not part of the product

Email alerts, CV upload, auto-apply, recommendations outside a search, employer advertising, generated
posting summaries, an application tracker and mobile apps.
