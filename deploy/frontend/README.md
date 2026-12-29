---
summary: The Worker boundary that serves the compiled frontend and forwards API requests, and its tests.
read_when: Deploying, checking or rolling back the site, or changing same-origin API routing, frontend security headers or the compiled web build.
---

# Frontend boundary

`worker.mjs` is the HTTP boundary, imported into the self-contained `web/src/public/worker.ts` build. The
compiled Worker renders the shared React public views, serves compiled Vite assets and streams `/api/v1` to
the configured HTTPS backend. It reads the private ingress binding for API authentication and the keys
of the [person check](../../docs/auth.md#check-that-a-person-asks), about which it asks Cloudflare. It has no
other provider credentials, no application data, model calls or entitlement logic.

It serves the public origin only. A `GET` or `HEAD` for the same host over `http://` gets a 308 to the same address
over HTTPS; every other host, port or method outside that origin gets 403.

### Files served without the Worker

Cloudflare serves `/assets/*` and `/fonts/*` itself. That costs no Worker request, so these files also stay available when
the plan's daily requests are used up. `frontend-configure.mjs` writes their headers into `_headers`: the security headers of the Worker,
`noindex` in any case, and the time a browser may keep them. The smoke test compares the bytes and headers of each.
Every other file is named in `run_worker_first`, so the Worker answers for it. A path without a file goes to the Worker too,
which answers 404 and lets nobody keep that.

The checks of the Worker do not apply to an existing file there. A former address and plain `http://` serve it
instead of leading to the public origin, and Cloudflare's own answer to another method than `GET` or `HEAD` has none of these headers. The
page itself always passes the Worker. No other hostname reaches the files: `workers_dev` and `preview_urls` are off.

- `worker.test.mjs` covers routing, privacy headers and streaming.
- `artifact.test.mjs` covers builds from exact committed source, secret/symlink rejection, retained
  compiled-byte packaging and drift detection.

The public-document suite imports the built Worker, so run `npm run build` first. Then run
`npm run test:node -- deploy/frontend/*.test.mjs`.

## Web build

`scripts/frontend-prepare.mjs` builds the web files of an exact commit. They ship as `web/` in the
[release](../release/README.md): `assets/`, `worker.mjs` and `release.json`, without a backend origin or
runtime configuration. Its `verifyArtifact` checks them against their source, tree and digest.

`scripts/frontend-configure.mjs` writes runtime configuration for a web build. Its deployment mode
(`preview` by default, or `production`) and whether search engines may index the site are bound into the
configuration digest. Only `preview` may run without an API or on `workers.dev`, and such a test deployment is never
indexed.

## Search engines

`indexing` in `site.json` says whether search engines may index the site. It is off unless it is `true`, and it takes
effect with the next `deploy`. It does not depend on whether search and sign-in are open.

- While it is off, every page, file and API answer carries `X-Robots-Tag: noindex, nofollow, noarchive`, and the pages say it
  in their head too.
- While it is on, public pages and notices carry no such header. Pages with a reason of their own keep it: those that do not
  exist, filtered lists, and views that belong to one reader. API answers and assets always carry it.
- A page that is unavailable for the moment answers 503 without a reason of its own, so that an outage does not take it out of
  an index.
- `robots.txt` is the same in both states. A crawler that may not read a page does not see its `noindex`. There is no sitemap.

## Site

`site.json` describes the site; [Address](#address) says what each entry does. `site.mjs` is the operator's command for
it. It changes only that Worker and its public hostname, and refuses names outside the site's own `zone`.

```sh
node deploy/frontend/site.mjs check
node deploy/frontend/site.mjs deploy <extracted-release> <build-id> [--host-closed]
node deploy/frontend/site.mjs smoke <extracted-release> <build-id> <open|closed>
node deploy/frontend/site.mjs notices <extracted-release> <build-id>
node deploy/frontend/site.mjs health
node deploy/frontend/site.mjs rollback <version-id>
```

- `check` needs no credential. It compares the site's address with the one the host has, and names every missing DNS record: the address of the API hostname, and SPF, MX,
  DKIM and DMARC for sign-in mail. The API hostname is a public hostname of the Cloudflare tunnel, added in the
  Cloudflare dashboard for `http://127.0.87.1:8787`. The command never changes a tunnel.
- `deploy` runs the same check first. It verifies the [release](../release/README.md) against the build ID, which
  is the one that runs on the [host](../host/README.md), and refuses a public hostname that another Worker or DNS
  record already serves, or a hostname the Worker has and `site.json` does not name. It uploads the code, the secret
  `API_INGRESS_SECRET` and the two keys of the person check as one version. Without the keys it asks the API and goes on
  only when sign-in is closed; one key alone, or a test key of Cloudflare, is always refused. Its result says
  `personCheck: "uploaded"`, or `"unchanged"` without keys: keys of an earlier deployment then stay in use, because
  Cloudflare keeps every secret that a deployment does not name. To take the keys away, delete both secrets of the Worker
  in the Cloudflare dashboard. `personCheck.reason` in `/api/v1/health` is `not_configured` when the Worker has none.
  A release with other notices than the site serves is refused until the API says that sign-in is closed: the
  [host](../host/README.md#new-notices) comes first and closes it. When the site cannot reach the API, for example after
  a change of the ingress secret, look at `status` on the host, and add `--host-closed` only when it says `"open": false`.
- `smoke` compares every served file with the release. It fails when search and sign-in are not in the state it is given, or
  when a page's `X-Robots-Tag` does not follow `indexing`, and prints both as `open` and `indexing`.
- `notices` needs no credential. It compares the served privacy and usage notices with the release in every language.
- `health` needs no credential and makes no model call, so it can run often. It prints the age of the last accepted
  [ingest sweep](../../docs/job-data.md) and the age of the listings, counted from the source's last change
  ([freshness](../../docs/job-data.md#freshness)). A recent sweep with old listings means that the source stands still.
  It exits with 1 when the last ingest run failed or was refused, the API no longer calls the listings current or has
  paused them, new browsers get no sign-in code because the person check does not work, the API or runner is not ready,
  the host has another address than the site, or a part that the API checks itself reports a problem. It names each part.
- `rollback` returns to the version it names; sent again, it changes nothing. Without a version it only prints the
  one that served before the active release at the same address, never one that was itself rolled back. It refuses a version
  that was deployed for another address, or does not say for which. It reads the last ten versions and
  deployments; the Cloudflare dashboard lists older ones. When the release changed the API or the
  notices, roll the host back first. The command compares the served notices before and after; when they changed, or could
  not be compared, and the API does not say that sign-in is closed, it exits with 1 after the rollback.

A version keeps the ingress secret it was uploaded with. Rolling back past a change of that secret closes the API,
unless the host is rolled back to the same secret; after a leaked secret, deploy again instead.

`deploy` and `rollback` read `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment; `deploy`
also reads `JUSTUP_TRUSTED_INGRESS_SECRET`, the value the API has, and `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`
of the Turnstile widget. Deploy the site with both keys before sign-in opens. The token needs DNS and Workers Routes edit on
the site's zone and Workers Scripts edit on the account. Wrangler is pinned with its packages in `wrangler/`.

## Address

No other file of the repository names an address of the site; `address.test.mjs` fails when one does, and builds the web
files for a second, invented address to see that nothing of the first is left.

| `site.json` | Used for |
| --- | --- |
| `zone` | The Cloudflare zone. Every name below is in it, and the DMARC record belongs to it. |
| `publicOrigin` | The Worker's hostname, canonical and language links, and what every command and check asks. [`JUSTUP_ORIGIN`](../host/settings.md) of the host must be the same: from it come the origin check, the addresses of the notices, and Stripe's return addresses. |
| `formerOrigins` | Earlier addresses in the same zone, `[]` without one. The Worker keeps their hostnames and sends `GET` and `HEAD` on to the same path and query at `publicOrigin`; it refuses everything else there, the API included. |
| `apiOrigin` | The API's hostname, where the tunnel ends. |
| `mailSender` | The sender of sign-in mail, which the notices name too. The SPF, MX and DKIM names follow from its domain. |

Cookies belong to the exact hostname, and the content security policy and `robots.txt` name none. A new `mailSender` changes
the text of the notices, so they need a new approval; a new hostname does not change them.

### Moving the site

`publicOrigin` can be a hostname or the bare domain. A move is a commit with its own [release](../release/README.md), because the
host takes the address from the release too. The commit sets `publicOrigin` to the new address, puts the old one into
`formerOrigins` and leaves `indexing` as it is. Moving back is another such commit, with the two exchanged. From its checkout:

1. Write the [host configuration](../host/README.md#configuration) for the release, with the new `JUSTUP_ORIGIN` and notice
   addresses in `JUSTUP_POLICY_LOCALES`, and deploy both on the host. Until step 2 is done, pages load and every change is
   refused.
2. `site.mjs check`, then `site.mjs deploy` with the same release. Both refuse when the host has another address than
   `site.json`. The new hostname must have no DNS record of its own.
3. Change the address of the existing Stripe webhook endpoint. Stripe follows no redirect, and repeats what failed meanwhile.
4. `site.mjs smoke`, which also follows the old address, and `site.mjs health`.
5. Later, and on its own: a commit with `indexing` set to `true`. From its checkout `deploy` and `smoke` the release that already
   runs. The host is not involved.

Readers are signed out, a sign-in code asked for before the move is void, and a visitor's search ends, because cookies stay
with the old hostname. An address in another zone needs a redirect rule in Cloudflare instead of `formerOrigins`.

A rollback cannot cross a move, because a version and a host release keep the address they were deployed with. `site.mjs
rollback` refuses it and changes nothing. The host's `rollback` does not know: it brings the old address back, and
every change is then refused until the release of the move is deployed on the host again. To run older code at the new address, revert
it in a new commit, and deploy that release on the host and then on the site.

## Person check

After each deployment with a new key, and after each change of the public host name or of the widget, sign in once for real
in a private browser window. Nothing else proves that Cloudflare's widget works on the site.

| What fails | Where it shows |
| --- | --- |
| Secret key wrong, widget or `JUSTUP_ORIGIN` for another host name, Cloudflare gives the Worker no answer | `personCheck.reason` in `/api/v1/health`, from the second failure in a row, and `health` |
| Site key wrong, host name missing from the widget, script or frame blocked by the content security policy | Only in the browser. `personCheck.reason` stays null, because no token reaches the server. The console has `Person check failed` with `no answer`, with [Cloudflare's code](https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/), or the browser's own line about a blocked address |

The reason `other_host` asks for a look and does not prove an outage. A host name in the widget also admits its
subdomains, so a token made on one of them passes at Cloudflare and is refused here, while sign-in works on the site.

## Smoke test

After a deployment, run the file comparison and the browser checks:

```sh
node deploy/frontend/site.mjs smoke <extracted-release> <build-id> <open|closed>
JUSTUP_SMOKE_URL=<publicOrigin> JUSTUP_SMOKE_COMMIT=<commit> npm run test:browser
```

The browser checks that the Worker, the API and the runner run that commit, and that one signed-out search shows
listings at most four days old. Each run makes one paid model call for that search and creates a visitor, which
it deletes.

It also reads the landing page, the catalogue, one company page and both notices in every language, and fails on
words of an unfinished product. `KNOWN` in `tests/browser/site-checks.mjs` lists the places that still have such a
word; the check fails when one of them no longer does, so the list stays exact. Employers' own words are not
checked. CI runs the same checks against the built app on the real server.
