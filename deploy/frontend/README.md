---
summary: The Worker boundary that serves the compiled frontend and forwards API requests, and its tests.
read_when: Changing same-origin API routing, frontend security headers or the retained frontend artifact.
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

## Retained artifact

`.github/workflows/frontend-artifact.yml` cold-builds the exact event commit with Node 24.22.2, without
deployment secrets or persisted checkout credentials, verifies the retained bytes and uploads `assets/`,
`worker.mjs` and `release.json` for seven days. The artifact carries no backend origin or runtime
configuration. `verifyArtifact` in `scripts/frontend-prepare.mjs` checks an extracted artifact against its
`release.json` source, tree and digest.

`scripts/frontend-configure.mjs` writes runtime configuration for a retained artifact. Its deployment mode
(`preview` by default, or `production`) is bound into the configuration digest and selects the indexing rules
for public documents and policies; private API and error responses stay protected in both modes.

The workflow pins official actions by commit: checkout v7.0.1, setup-node v7.1.0 and upload-artifact v7.0.2.
