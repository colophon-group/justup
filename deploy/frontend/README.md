---
summary: The Worker boundary that serves the compiled frontend and forwards API requests, and its tests.
read_when: Changing same-origin API routing, frontend security headers or the compiled web build.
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
