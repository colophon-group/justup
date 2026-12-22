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
download addresses in `runtimes.json`. It writes `justup-release.tar.gz` and prints the build ID and the
archive's SHA-256. A failed build leaves no output directory.

| Path in the archive | Holds |
| --- | --- |
| `app/server/` | The server modules and data, without tests. |
| `app/scripts/` | The operator commands for [company setup](../../scripts/company-requests/README.md) and the [Hiring Wire](../../scripts/hiring-wire/README.md). |
| `web/` | The [web build](../frontend/README.md#web-build). |
| `units/` | Every systemd unit under `deploy/`. |
| `runtime/` | Node for linux-arm64 and its licence. |
| `cloudflared/` | `cloudflared` for linux-arm64 and its licence. |
| `release.json` | Source commit and tree, runtime versions, and the mode, size and SHA-256 of every file. |

The build imports every packaged module outside the checkout, so a missing file fails the build.

## Build ID

The build ID is the SHA-256 of the content of `release.json`. It is the `JUSTUP_BUILD_ID` of the API and the
runner, beside `JUSTUP_SOURCE_COMMIT`. The `Release build` workflow builds each push to `main` and shows its
build ID in the run summary. Compare a local build ID with it before using the archive. Compare build IDs,
not archive digests: compression can differ between machines.

`release.mjs` checks an extracted archive and refuses a changed, added, linked or missing file:

```sh
node deploy/release/release.mjs <extracted-directory>
```

## Pinned runtimes

`runtimes.json` names the version, address and SHA-256 of each download. The build refuses other bytes and
executables that are not linux-arm64. To update one, take the checksum from the publisher:
`https://nodejs.org/dist/v<version>/SHASUMS256.txt` for Node, the GitHub release notes for `cloudflared`.
The bundled Node is the version CI tests with; `build.test.mjs` fails when they differ.
