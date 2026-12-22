---
summary: The Worker boundary that serves the compiled frontend and forwards API requests, and its tests.
read_when: Deploying, checking or rolling back the site, or changing same-origin API routing, frontend security headers or the compiled web build.
---

# Frontend boundary

`worker.mjs` is the HTTP boundary, imported into the self-contained `web/src/public/worker.ts` build. The
compiled Worker renders the shared React public views, serves compiled Vite assets and streams `/api/v1` to
the configured HTTPS backend. It reads only the private ingress binding for API authentication; it has no
provider credentials, application data, model calls or entitlement logic.

- `worker.test.mjs` covers routing, privacy headers and streaming.
- `artifact.test.mjs` covers builds from exact committed source, secret/symlink rejection, retained
  compiled-byte packaging and drift detection.

The public-document suite imports the built Worker, so run `npm run build` first. Then run
`node --test deploy/frontend/*.test.mjs`.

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
node deploy/frontend/site.mjs deploy <extracted-release>/web
node deploy/frontend/site.mjs rollback
```

- `check` needs no credential. It names every missing DNS record: the address of the API hostname, and SPF, MX,
  DKIM and DMARC for sign-in mail. The API hostname is a public hostname of the Cloudflare tunnel, added in the
  Cloudflare dashboard for `http://127.0.0.1:8787`. The command never changes a tunnel.
- `deploy` runs the same check and stops if a record is missing. It verifies the web build, writes
  `wrangler.json` beside it, uploads the Worker with its hostname and then sets the Worker's secret
  `API_INGRESS_SECRET`. Use the `web/` directory of the release that runs on the [host](../host/README.md).
- `rollback` returns the Worker to its previous version. Roll the host back as well when the release changed the API.

`deploy` and `rollback` read `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment; `deploy`
also reads `JUSTUP_TRUSTED_INGRESS_SECRET`, the value the API has. The token needs DNS and Workers Routes edit on
`justup.work` and Workers Scripts edit on the account. Wrangler is pinned with its packages in `wrangler/`.

## Smoke test

After a deployment, `scripts/frontend-smoke.mjs` compares every served file with the web build, and a browser
checks the site:

```sh
node scripts/frontend-smoke.mjs https://preview.justup.work <extracted-release>/web
JUSTUP_SMOKE_URL=https://preview.justup.work JUSTUP_SMOKE_COMMIT=<commit> npm run test:browser
```

The browser test checks that the Worker, the API and the runner run that commit, that public pages read as a
finished product in every language, and that one signed-out search shows listings at most four days old. The
search makes one model call and creates a visitor, which the test deletes. CI runs the same checks against the
built app on the real server.
