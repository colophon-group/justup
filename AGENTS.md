# AGENTS.md

Instructions for coding agents working in this repository.

- Node.js 24 (CI pins 24.22.2), Python 3. Install with `npm ci`.
- The web app is React with strict TypeScript in `web/`. The server is plain Node ES modules in `server/`
  with built-in `node:http`, `node:crypto` and `node:sqlite`; do not add a framework or package where a
  built-in serves.
- Run the tests that cover your change: `npm run typecheck`, `npm run test:web`,
  `node --test server/<module>.test.mjs`, `npm run test:python`. `npm run test:deployment` and
  `npm run test:browser` need `npm run build` first.
- Server tests sit next to their module as `*.test.mjs`, use isolated SQLite and fixed clocks, and never call
  a real provider.
- Read the short header of a file and the nearest directory README before editing. The
  [guidebook](docs/README.md) lists the guides.
- Docs describe the code as it is. Update the owning guide in the same change as the behaviour.
- Work on a `work/<slug>` branch and open a pull request into `main`. Complete the checklist in the pull
  request template. A maintainer reviews and merges; `CI / decision` must pass. See the
  [development guide](docs/development-process.md).
- Do not add AI-assistant attribution to commits, pull requests or code.
