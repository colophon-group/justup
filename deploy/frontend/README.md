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
(`preview` by default, or `production`) is bound into the configuration digest and selects the indexing rules
for public documents and policies; private API and error responses stay protected in both modes.

## Site

`site.json` names the site: its Worker, its two hostnames and its mail records. `site.mjs` is the operator's
command for it. It changes only that Worker and its public hostname, and refuses names outside `justup.work`.

```sh
node deploy/frontend/site.mjs check
node deploy/frontend/site.mjs deploy <extracted-release> <build-id>
node deploy/frontend/site.mjs smoke <extracted-release> <build-id>
node deploy/frontend/site.mjs health
node deploy/frontend/site.mjs rollback <version-id>
```

- `check` needs no credential. It names every missing DNS record: the address of the API hostname, and SPF, MX,
  DKIM and DMARC for sign-in mail. The API hostname is a public hostname of the Cloudflare tunnel, added in the
  Cloudflare dashboard for `http://127.0.0.1:8787`. The command never changes a tunnel.
- `deploy` runs the same check first. It verifies the [release](../release/README.md) against the build ID, which
  is the one that runs on the [host](../host/README.md), and refuses a public hostname that another Worker or DNS
  record already serves. It uploads the code, the ingress secret and the two keys of the person check as one version.
  Without the keys it asks the API and goes on only when sign-in is closed; one key alone, or a test key of
  Cloudflare, is always refused. Its result says `personCheck: "uploaded"`, or `"unchanged"` without keys: keys of an
  earlier deployment then stay in use, because Cloudflare keeps every secret that a deployment does not name. To take the
  keys away, delete both secrets of the Worker in the Cloudflare dashboard. `personCheck.reason` in `/api/v1/health` is
  `not_configured` when the Worker has none.
- `smoke` compares every served file with the release.
- `health` needs no credential and makes no model call, so it can run often. It prints the age of the last accepted
  [ingest sweep](../../docs/job-data.md) and the age of the listings, counted from the source's last change
  ([freshness](../../docs/job-data.md#freshness)). A recent sweep with old listings means that the source stands still.
  It exits with 1 when the last ingest run failed or was refused, the API no longer calls the listings current or has
  paused them, new browsers get no sign-in code because the person check does not work, or the API or runner is not ready.
- `rollback` returns to the version it names; sent again, it changes nothing. Without a version it only prints the
  one that served before the active release, never one that was itself rolled back. It reads the last ten versions and
  deployments; the Cloudflare dashboard lists older ones. Roll the host back as well when the release changed the API.

A version keeps the ingress secret it was uploaded with. Rolling back past a change of that secret closes the API,
unless the host is rolled back to the same secret; after a leaked secret, deploy again instead.

`deploy` and `rollback` read `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment; `deploy`
also reads `JUSTUP_TRUSTED_INGRESS_SECRET`, the value the API has, and `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`
of the Turnstile widget. Deploy the site with both keys before sign-in opens. The token needs DNS and Workers Routes edit on
`justup.work` and Workers Scripts edit on the account. Wrangler is pinned with its packages in `wrangler/`.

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
node deploy/frontend/site.mjs smoke <extracted-release> <build-id>
JUSTUP_SMOKE_URL=https://preview.justup.work JUSTUP_SMOKE_COMMIT=<commit> npm run test:browser
```

The browser checks that the Worker, the API and the runner run that commit, and that one signed-out search shows
listings at most four days old. Each run makes one paid model call for that search and creates a visitor, which
it deletes.

It also reads the landing page, the catalogue, one company page and both notices in every language, and fails on
words of an unfinished product. `KNOWN` in `tests/browser/site-checks.mjs` lists the places that still have such a
word; the check fails when one of them no longer does, so the list stays exact. Employers' own words are not
checked. CI runs the same checks against the built app on the real server.
