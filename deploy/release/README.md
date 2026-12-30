---
summary: The release build: one archive with the server, web build, units and pinned runtimes of a commit.
read_when: Building or verifying a release, changing what it contains, or updating a pinned runtime.
---

# Release

`build.mjs` makes everything a deployment installs from one exact commit, away from the host. The `Release`
workflow (`.github/workflows/release.yml`) calls `release-build.yml` on each push to `main` (and on manual
dispatch for an older commit on `main`), keeps the archive for 30 days as the artifact `justup-release`, and
attests `justup-release.tar.gz` in a separate job that runs no repository or npm code. That archive is the one to
[deploy](../host/README.md#get-the-release).

```sh
node scripts/frontend-prepare.mjs <40-character-commit> <new-web-directory>
node deploy/release/build.mjs [--unmerged] [--downloads-dir <directory>] <40-character-commit> <web-directory> <new-output-directory>
```

The build rules come from the checkout, and everything else from the commit. The build therefore refuses unless
`HEAD` is the named commit, no tracked file is changed, and the commit is on `origin/main` as last fetched.
`--unmerged` leaves out only the last check, for pull requests, and marks the release: the result has
`"onMain": false` and `release.json` has `"unmerged": true`, which changes the build ID.

The [web build](../frontend/README.md#web-build) runs the code of npm packages. The workflow makes it in a job of its own, on
another machine than the archive. Run it only where no credential can be read: its filtered environment does not keep a package
from reading the files of the user who starts it. `build.mjs` runs none of that code. It takes only the files that the
web build's manifest names, and refuses changed bytes and a web build of another commit.

`build.mjs` needs Node 24, `git` and `tar`, reads no credential, and contacts only the download addresses in
`runtimes.json` — or reads them from a local directory when `--downloads-dir <directory>` is given. It writes
`justup-release.tar.gz` and prints the build ID, the
archive's SHA-256 and `noticesSha256`, which names the text of the privacy and usage notices. A failed build
leaves no output directory. When npm or a compiler fails, `frontend-prepare.mjs` prints its output on standard error.

| Path in the archive | Holds |
| --- | --- |
| `app/` | The entry points that run on the host, and the modules and data files they reach. |
| `web/` | The [web build](../frontend/README.md#web-build). |
| `units/` | Every systemd unit under `deploy/`. |
| `host/` | The [host files](../host/README.md) that root installs: `justup-deploy`, service users and the login rule. |
| `runtime/` | Node for linux-arm64 and its licence. |
| `cloudflared/` | `cloudflared` for linux-arm64 and its licence. |
| `age/` | `age` for linux-arm64, which encrypts backups, and its licence. |
| `policy-proof.json` | The commit, the digest of the web assets, whether the notices describe Plus, and the version and SHA-256 of every notice. The [host](../host/README.md#deploy) gives it to the API. The build refuses a missing or unapproved notice, and notices of two sets. |
| `settings.json` | The names of the [host settings](../host/settings.md) of this commit, and which are required. |
| `release.json` | Source commit and tree, runtime versions, the [schema](../../docs/schema.md) number of the database it opens, and the mode, size and SHA-256 of every file. |

`ENTRY_POINTS` in `build.mjs` lists what runs on the host: the API, the runner,
the ingest, the [operator mail](../host/README.md#operator-mail), the [backup](../host/README.md#backups), and the operator commands for [company setup](../../scripts/company-requests/README.md), the
[Hiring Wire](../../scripts/hiring-wire/README.md) and [product records](../../docs/product-records.md). Tests,
fixtures, fakes, evaluations and the local launcher are not shipped.

The build follows static imports, dynamic imports and `new URL(…, import.meta.url)` data paths from the entry
points. A missing file, an npm package or a path computed at run time fails the build. It then imports every
shipped module outside the checkout.

## Build ID

The build ID is the SHA-256 of the content of `release.json`. It is the `JUSTUP_BUILD_ID` of the API and the
runner, beside `JUSTUP_SOURCE_COMMIT`. The run summary of the
`Release` workflow shows both, the SHA-256 of the archive, and the attestation link. Another machine can produce different web
bytes, and so another build ID, from the same commit. Archive digests also depend on the compression library.

`release.mjs` checks an extracted archive and refuses a changed, added, linked or missing file, and any
file or directory with a set-ID or sticky bit or write access for group or others. The archive has no directory
entries, so extract it under `umask 022`:

```sh
(umask 022 && tar -xzf justup-release.tar.gz -C <empty-directory>)
node deploy/release/release.mjs <empty-directory>
```

## Pinned runtimes

`runtimes.json` names the version, address and SHA-256 of each download. The build refuses other bytes and
executables that are not linux-arm64. For an offline or emergency local build (for example, while GitHub is
unavailable), pass `--downloads-dir <directory>` so `build.mjs` reads every pinned runtime file from that
directory without touching the network. Store each file under its 64-character SHA-256 digest (preferred, so
multiple versions or identical filenames such as `LICENSE` never collide) or its URL filename; missing files,
symlinks, non-regular files and SHA-256 mismatches are refused. To update a runtime, take the checksum from the
publisher:
`https://nodejs.org/dist/v<version>/SHASUMS256.txt` for Node, the GitHub release
notes for `cloudflared`, the asset digests of the GitHub release for `age`.
The bundled Node is the version CI tests with; `build.test.mjs` fails when they differ.

## Signing a release

Every deployment and `justup-deploy install` requires a signed deployment statement (`statement.json` and
`statement.json.sig`, each at most 4 KiB) produced by `sign.mjs` on the owner's machine (away from coding agents and host
credentials):

```sh
node deploy/release/sign.mjs --key <ssh-private-key> \
  [--emergency <reason>] [--no-return | --oldest-allowed <utc>] \
  [--last-commit <sha> | --previous-statement <path>] \
  <archive> <config-digests-or-dir> <output-directory>
```

`sign.mjs` unpacks and verifies the archive with `release.mjs`, hashes the archive, reads the configuration SHA-256 digests
from either the JSON report printed by [`config.mjs`](../host/README.md#configuration) (which contains `configDigests` and
no secret values) or a `config/` directory, and signs `statement.json` with `ssh-keygen -Y sign -n justup-release`.

- **Default (`origin: "main"`):** refuses any `unmerged` release, runs `gh attestation verify` with
  `--repo colophon-group/justup`, `--signer-workflow colophon-group/justup/.github/workflows/release.yml`,
  `--source-ref refs/heads/main` and `--deny-self-hosted-runners`, and prints commits merged since `--last-commit` (or the
  commit in `--previous-statement`) when local git history has them.
- **Emergency (`--emergency "<reason>"`):** skips GitHub attestation, records `origin: "emergency"` and `reason`, and allows
  `unmerged` archives (for example, an offline repair built with `--downloads-dir` while GitHub is down).
- **Floor (`--no-return` / `--oldest-allowed`):** `--no-return` sets `oldestAllowed` to `signedAt` so that once the release
  proves healthy on the host, manual `rollback` to any earlier-signed release is refused while automatic rollback on a
  failed activation still works. `--previous-statement` carries an existing `oldestAllowed` forward unless overridden.
