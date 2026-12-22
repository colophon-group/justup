---
summary: The release build: one archive with the server, web build, units and pinned runtimes of a commit.
read_when: Building or verifying a release, changing what it contains, or updating a pinned runtime.
---

# Release

`build.mjs` makes everything a deployment installs from one exact commit, away from the host:

```sh
node deploy/release/build.mjs <40-character-commit> <new-output-directory>
```

It needs Node 24, `git`, `npm` and `tar`, reads no credential, and contacts only the npm registry and the
download addresses in `runtimes.json`. It writes `justup-release.tar.gz` and prints the build ID, the
archive's SHA-256 and `noticesSha256`, which names the text of the privacy and usage notices. A failed build leaves no output directory.

| Path in the archive | Holds |
| --- | --- |
| `app/` | The entry points that run on the host, and the modules and data files they reach. |
| `web/` | The [web build](../frontend/README.md#web-build). |
| `units/` | Every systemd unit under `deploy/`. |
| `host/` | The [host files](../host/README.md) that root installs: `justup-deploy`, service users and the login rule. |
| `runtime/` | Node for linux-arm64 and its licence. |
| `cloudflared/` | `cloudflared` for linux-arm64 and its licence. |
| `policy-proof.json` | The commit, the digest of the web assets, and the version and SHA-256 of every notice. The [host](../host/README.md#deploy) gives it to the API. The build refuses a missing or unapproved notice. |
| `settings.json` | The names of the [host settings](../host/settings.md) of this commit, and which are required. |
| `release.json` | Source commit and tree, runtime versions, and the mode, size and SHA-256 of every file. |

`ENTRY_POINTS` in `build.mjs` lists what runs on the host: the API, the runner,
the ingest, the operator commands for [company setup](../../scripts/company-requests/README.md), the
[Hiring Wire](../../scripts/hiring-wire/README.md) and [product records](../../docs/product-records.md), and the
JEV qualification command, which runs only on the host with the runner's key and database. Tests, fixtures, fakes
and the local launcher are not shipped.

The build follows static imports, dynamic imports and `new URL(…, import.meta.url)` data paths from the entry
points. A missing file, an npm package or a path computed at run time fails the build. It then imports every
shipped module outside the checkout.

## Build ID

The build ID is the SHA-256 of the content of `release.json`. It is the `JUSTUP_BUILD_ID` of the API and the
runner, beside `JUSTUP_SOURCE_COMMIT`. The `Release build` workflow builds each push to `main` and
shows its build ID in the run summary. Another machine can produce different web bytes, and so another build ID,
from the same commit. Archive digests also depend on the compression library.

`release.mjs` checks an extracted archive and refuses a changed, added, linked or missing file, and any
file or directory with a set-ID or sticky bit or write access for group or others. The archive has no directory
entries, so extract it under `umask 022`:

```sh
(umask 022 && tar -xzf justup-release.tar.gz -C <empty-directory>)
node deploy/release/release.mjs <empty-directory>
```

## Pinned runtimes

`runtimes.json` names the version, address and SHA-256 of each download. The build refuses other bytes and
executables that are not linux-arm64. To update one, take the checksum from the publisher:
`https://nodejs.org/dist/v<version>/SHASUMS256.txt` for Node, the GitHub release notes for `cloudflared`.
The bundled Node is the version CI tests with; `build.test.mjs` fails when they differ.
