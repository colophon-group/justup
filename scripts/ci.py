"""Select and run Justup CI suites; read when changing impact or full-run rules."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]
GUIDELINES = {f"Q{n}" for n in range(1, 11)} | {f"T{n}" for n in range(1, 5)}
CHECK = re.compile(r"^\s*-\s*\[([ xX])\]\s*((?:Q|T)\d+)\b.*?—\s*(Applied|N/A):\s*(.*?)\s*$")
MARKDOWN_LINK = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
MARKDOWN_HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$")
MARKDOWN_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
MARKDOWN_HEADER = re.compile(r"\A---\n(.*?)\n---\n", re.DOTALL)
WORK_BRANCH = re.compile(r"^work/[a-z0-9]+(?:-[a-z0-9]+)+$")
FULL_SUITES = ("typecheck", "build", "web", "deployment", "server", "browser")
# The browser suite contains the assembled journeys, so a full run never selects them separately.
SUITES = (*FULL_SUITES, "assembled")
IMPACT = {
    "docs": (),
    "web": ("typecheck", "build", "web", "deployment", "browser"),
    # The web contract suite consumes real server feed and company-report output;
    # the assembled journeys run the built app against the real server.
    "server": ("build", "web", "server", "deployment", "assembled"),
    "shared": FULL_SUITES,
    "deployment": ("build", "deployment", "server", "browser"),
    "tooling": FULL_SUITES,
    "unknown": FULL_SUITES,
}


def validate_branch_name(name: str) -> None:
    if not WORK_BRANCH.fullmatch(name):
        raise ValueError(
            "Name the branch for the work: work/<semantic-slug>. "
            "Do not use a contributor or agent prefix."
        )


def run(*command: str, capture: bool = False) -> str:
    result = subprocess.run(command, cwd=ROOT, text=True, check=True, capture_output=capture)
    return result.stdout if capture else ""


def validate_pr_body(body: str | None) -> None:
    if not body:
        raise ValueError("Pull request description is empty; complete the repository template.")
    seen: set[str] = set()
    for line in body.splitlines():
        match = CHECK.match(line)
        if not match:
            continue
        checked, guideline, disposition, explanation = match.groups()
        if guideline not in GUIDELINES or guideline in seen:
            raise ValueError(f"Unexpected or repeated checklist item: {guideline}")
        seen.add(guideline)
        if checked.lower() != "x":
            raise ValueError(f"Check {guideline} after giving its explanation.")
        cleaned = explanation.strip().strip("[]").lower()
        without_links = MARKDOWN_LINK.sub("", explanation)
        if not cleaned or cleaned in {
            "explanation or evidence",
            "current behavior documented or specific n/a reason",
            "what was replaced or removed, or specific n/a reason",
            "not needed",
            "not applicable",
            "n/a",
            "yes",
            "done",
        } or "[" in without_links or "]" in without_links:
            raise ValueError(f"Replace the placeholder with a specific {disposition} explanation for {guideline}.")
    missing = GUIDELINES - seen
    if missing:
        raise ValueError("Complete every checklist item: " + ", ".join(sorted(missing)))


def changed_paths(base: str, head: str) -> list[str]:
    if not re.fullmatch(r"[0-9a-f]{40}", base) or not re.fullmatch(r"[0-9a-f]{40}", head):
        raise ValueError("The pull-request event lacks exact Git commit IDs.")
    output = run("git", "diff", "--name-only", "--no-renames", f"{base}...{head}", capture=True)
    paths = sorted(set(output.splitlines()))
    if not paths:
        raise ValueError("The pull request has no changed paths to check.")
    return paths


def classify(path: str) -> str:
    if path in {"README.md", "LICENSE", "AGENTS.md", ".github/PULL_REQUEST_TEMPLATE.md", "scripts/README.md"} or (path.startswith("deploy/") and path.endswith("/README.md")):
        return "docs"
    if path.startswith("docs/") and path.endswith(".md"):
        return "docs"
    if path.startswith(".github/ISSUE_TEMPLATE/") and path.endswith(".md"):
        return "docs"
    if path.endswith(".md") and path.startswith(("apps/", "src/", "web/", "server/")):
        return "docs"
    if path.startswith("deploy/") or (path.startswith("scripts/frontend-") and path.endswith(".mjs")):
        return "deployment"
    if path in {"scripts/ci.py", "scripts/test-server.mjs", "scripts/test-deployment.mjs", "scripts/test-web.mjs", ".gitignore", ".github/CODEOWNERS"} or path.startswith(".github/workflows/"):
        return "tooling"
    if path in {"package.json", "package-lock.json", "npm-shrinkwrap.json", "vite.config.ts", "tsconfig.json"}:
        return "tooling"
    if path.startswith(("web/", "tests/browser/", "src/public/")):
        return "web"
    if path in {"server/geonames-country-codes.mjs", "server/geonames-country-codes.d.mts",
                "server/hiring-wire-phrase.mjs", "server/hiring-wire-phrase.d.mts"}:
        return "shared"
    if path.startswith("server/"):
        return "server"
    if path.startswith(("vite.config.", "tsconfig")) or path.startswith("playwright.config."):
        return "tooling"
    return "unknown"


def select(paths: list[str], full_override: bool) -> tuple[tuple[str, ...], str]:
    kinds = {classify(path) for path in paths}
    wanted = {suite for kind in kinds for suite in IMPACT[kind]}
    if "browser" in wanted:
        wanted.discard("assembled")
    selected = FULL_SUITES if full_override else tuple(suite for suite in SUITES if suite in wanted)
    if full_override:
        reason = "full-ci label requested every available suite"
    elif "unknown" in kinds:
        reason = "unrecognized path requires the full suite"
    else:
        reason = "reviewed impact map: " + ", ".join(sorted(kinds))
    return selected, reason


def heading_anchors(document: Path) -> set[str]:
    """Return the fragment identifiers GitHub gives the document's headings."""
    anchors: set[str] = set()
    fence = ""
    for line in document.read_text(encoding="utf-8").splitlines():
        marker = MARKDOWN_FENCE.match(line)
        if fence:
            if marker and marker.group(1).startswith(fence):
                fence = ""
            continue
        if marker:
            fence = marker.group(1)
            continue
        heading = MARKDOWN_HEADING.match(line)
        if not heading:
            continue
        text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading.group(1))
        slug = re.sub(r"[^\w\- ]", "", text.lower()).replace(" ", "-")
        anchor, repeat = slug, 0
        while anchor in anchors:
            repeat += 1
            anchor = f"{slug}-{repeat}"
        anchors.add(anchor)
    return anchors


def check_local_links(directory: Path = ROOT) -> int:
    count = 0
    anchors: dict[Path, set[str]] = {}
    for document in sorted(directory.rglob("*.md")):
        if any(part in {".git", "node_modules"} for part in document.parts):
            continue
        for raw in MARKDOWN_LINK.findall(document.read_text(encoding="utf-8")):
            target = raw.strip().split(" ", 1)[0].strip("<>")
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not (parsed.path or parsed.fragment):
                continue
            linked = (document.parent / unquote(parsed.path)).resolve() if parsed.path else document.resolve()
            if not linked.is_file():
                raise ValueError(f"Broken local link in {document.relative_to(directory)}: {raw}")
            if parsed.fragment and linked.suffix == ".md":
                if linked not in anchors:
                    anchors[linked] = heading_anchors(linked)
                if unquote(parsed.fragment) not in anchors[linked]:
                    raise ValueError(f"Link to a missing heading in {document.relative_to(directory)}: {raw}")
            count += 1
    return count


def check_guidebook(directory: Path = ROOT / "docs") -> int:
    index = directory / "README.md"
    if not index.is_file():
        raise ValueError("The docs directory needs a README guidebook.")
    linked: set[Path] = set()
    for raw in MARKDOWN_LINK.findall(index.read_text(encoding="utf-8")):
        target = raw.strip().split(" ", 1)[0].strip("<>")
        parsed = urlsplit(target)
        if parsed.scheme or not parsed.path:
            continue
        linked.add((directory / unquote(parsed.path)).resolve())

    guides = sorted(directory.glob("*.md"))
    for guide in guides:
        header = MARKDOWN_HEADER.match(guide.read_text(encoding="utf-8"))
        if not header:
            raise ValueError(f"Guide needs summary and read_when metadata: {guide.name}")
        fields = dict(line.split(":", 1) for line in header.group(1).splitlines() if ":" in line)
        if not all(fields.get(name, "").strip() for name in ("summary", "read_when")):
            raise ValueError(f"Guide needs summary and read_when metadata: {guide.name}")
        if guide != index and guide.resolve() not in linked:
            raise ValueError(f"Link this guide from docs/README.md: {guide.name}")
    return len(guides) - 1


def browser_scripts_present() -> bool:
    package = ROOT / "package.json"
    if not package.is_file():
        return False
    scripts = json.loads(package.read_text(encoding="utf-8")).get("scripts", {})
    return all(name in scripts for name in ("typecheck", "build", "test:web", "test:browser")) and (ROOT / "package-lock.json").is_file()


def full_script_present() -> bool:
    package = ROOT / "package.json"
    if not package.is_file() or not (ROOT / "package-lock.json").is_file():
        return False
    scripts = json.loads(package.read_text(encoding="utf-8")).get("scripts", {})
    return "test:full" in scripts


def append_summary(lines: list[str]) -> None:
    target = os.getenv("GITHUB_STEP_SUMMARY")
    if target:
        with open(target, "a", encoding="utf-8") as file:
            file.write("\n".join(lines) + "\n")


def run_pr(event_path: Path) -> None:
    event = json.loads(event_path.read_text(encoding="utf-8"))
    pr = event["pull_request"]
    validate_branch_name(pr["head"]["ref"])
    paths = changed_paths(pr["base"]["sha"], pr["head"]["sha"])
    full_override = any(label.get("name") == "full-ci" for label in pr.get("labels", []))
    selected, reason = select(paths, full_override)
    summary = ["### CI selection", f"- Target: `{pr['base']['ref']}`", f"- Reason: {reason}", "- Changed paths:"]
    summary.extend(f"  - `{path}` ({classify(path)})" for path in paths)
    summary.append("- Selected suites: " + (", ".join(selected) if selected else "policy and links only"))
    append_summary(summary)
    print("\n".join(summary))

    validate_pr_body(pr.get("body"))
    if (ROOT / "prototype").exists():
        raise ValueError("Remove the legacy browser directory; only the built web application may remain.")
    run("git", "diff", "--check", f"{pr['base']['sha']}...{pr['head']['sha']}")
    links = check_local_links()
    guides = check_guidebook()
    print(f"Checked {links} local Markdown links, {guides} indexed guides and all contribution checklist items.")

    if not selected:
        print("Runtime suites skipped: only guides and templates changed.")
        append_summary(["- Runtime suites: skipped; guides and templates only."])
        return
    run_suites(selected)


def run_suites(selected: tuple[str, ...]) -> None:
    total_started = time.monotonic()
    if not selected or any(suite not in SUITES for suite in selected):
        raise ValueError("CI selected an empty or unrecognized runtime suite set.")
    if "deployment" in selected and ("build" not in selected or selected.index("build") > selected.index("deployment")):
        raise ValueError("Deployment contracts require the production build first.")
    if selected == FULL_SUITES and not full_script_present():
        raise ValueError("A full run requires a registered test:full suite.")
    package = ROOT / "package.json"
    lockfile = ROOT / "package-lock.json"
    if not package.is_file() or not lockfile.is_file():
        raise ValueError("Selected suites require package.json and package-lock.json.")
    scripts = json.loads(package.read_text(encoding="utf-8")).get("scripts", {})
    commands = required_commands(selected, scripts)
    if "browser" in selected and not browser_scripts_present():
        raise ValueError("The browser suite is required but its runner or lockfile is missing.")
    selftest()
    started = time.monotonic()
    run("npm", "ci")
    append_summary([f"- Dependency installation: {time.monotonic() - started:.2f}s."])
    if "browser" in selected or "assembled" in selected:
        started = time.monotonic()
        run(str(ROOT / "node_modules/.bin/playwright"), "install", "--with-deps", "chromium")
        append_summary([f"- Browser installation: {time.monotonic() - started:.2f}s."])
    for suite, command in zip(selected, commands):
        started = time.monotonic()
        try:
            run("npm", "run", command)
        except subprocess.CalledProcessError:
            append_summary([f"- {suite}: failed after {time.monotonic() - started:.2f}s."])
            raise
        append_summary([f"- {suite}: passed in {time.monotonic() - started:.2f}s; test files appear in the runner log."])
    append_summary([f"- Selected runtime suites: passed in {time.monotonic() - total_started:.2f}s."])


def required_commands(selected: tuple[str, ...], scripts: dict[str, str]) -> tuple[str, ...]:
    commands = tuple(suite if suite in {"typecheck", "build"} else f"test:{suite}" for suite in selected)
    for command in commands:
        if command not in scripts:
            raise ValueError(f"Selected suite is missing {command}; CI cannot report success.")
    return commands


def run_full() -> None:
    append_summary(["### Full suite", "- Source: checked-out commit.", "- Selected suites: " + ", ".join(FULL_SUITES)])
    run_suites(FULL_SUITES)


def selftest() -> None:
    assert check_guidebook() > 0
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        metadata = "---\nsummary: A useful guide.\nread_when: Changing this topic.\n---\n"
        (directory / "README.md").write_text(metadata + "[One](one.md)\n", encoding="utf-8")
        (directory / "one.md").write_text(metadata + "# One\n", encoding="utf-8")
        assert check_guidebook(directory) == 1
        (directory / "README.md").write_text(metadata + "# Index\n", encoding="utf-8")
        try:
            check_guidebook(directory)
        except ValueError as error:
            assert "Link this guide" in str(error)
        else:
            raise AssertionError("An unlisted guide must fail validation")
        (directory / "README.md").write_text(metadata + "[One](one.md)\n", encoding="utf-8")
        (directory / "one.md").write_text("# One\n", encoding="utf-8")
        try:
            check_guidebook(directory)
        except ValueError as error:
            assert "summary and read_when" in str(error)
        else:
            raise AssertionError("A guide without navigation metadata must fail validation")
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        (directory / "one.md").write_text(
            "# Run `npm ci`, then [build](two.md)\n```sh\n# Not a heading\n```\n## Same\n## Same\n[Up](#same-1)\n",
            encoding="utf-8",
        )
        assert heading_anchors(directory / "one.md") == {"run-npm-ci-then-build", "same", "same-1"}
        (directory / "two.md").write_text("[One](one.md#run-npm-ci-then-build)\n", encoding="utf-8")
        assert check_local_links(directory) == 3
        for broken in ("one.md#not-a-heading", "#missing", "absent.md"):
            (directory / "two.md").write_text(f"[One]({broken})\n", encoding="utf-8")
            try:
                check_local_links(directory)
            except ValueError as error:
                assert broken in str(error)
            else:
                raise AssertionError(f"A dangling link must fail validation: {broken}")
    for name in ("work/neutral-branch-names", "work/fresh-job-workspace-browser-tests"):
        validate_branch_name(name)
    for name in ("codex/product-design", "feature/fresh-job-workspace", "work/agent", "hotfix/restore-login", "release/v1.2.3", "main"):
        try:
            validate_branch_name(name)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Invalid branch name passed validation: {name}")
    assert select(["docs/README.md"], False)[0] == ()
    assert select(["web/src/app/App.tsx"], False)[0] == ("typecheck", "build", "web", "deployment", "browser")
    assert select(["mystery/file"], False)[0] == FULL_SUITES
    assert select(["scripts/ci.py"], False)[0] == FULL_SUITES
    assert classify("scripts/README.md") == "docs"
    assert select(["LICENSE", "README.md"], False)[0] == ()
    assert classify("deploy/frontend/README.md") == "docs"
    assert select(["deploy/frontend/worker.mjs"], False)[0] == ("build", "deployment", "server", "browser")
    assert select(["scripts/frontend-smoke.mjs"], False)[0] == ("build", "deployment", "server", "browser")
    assert select(["new-server/runtime.go"], False) == (FULL_SUITES, "unrecognized path requires the full suite")
    assert select(["web/src/app/App.tsx"], True) == (FULL_SUITES, "full-ci label requested every available suite")
    assert select(["web/public/privacy.html", "web/policies/policies.css"], False)[0] == ("typecheck", "build", "web", "deployment", "browser")
    assert select(["docs/product.md"], True)[0] == FULL_SUITES
    for path in (".github/workflows/ci.yml", ".github/workflows/full-suite.yml"):
        assert select([path], False)[0] == FULL_SUITES
    assert classify("scripts/unregistered.mjs") == "unknown"
    assert classify("scripts/test-server.mjs") == "tooling"
    assert classify("scripts/test-web.mjs") == "tooling"
    assert select(["web/src/api/client.ts", "web/src/app/App.tsx", "web/src/styles/index.css"], False)[0] == ("typecheck", "build", "web", "deployment", "browser")
    assert select(["vite.config.ts", "tsconfig.json"], False)[0] == FULL_SUITES
    assert classify("web/README.md") == "docs"
    assert select(["deploy/ingest/justup-ingest.service", "deploy/ingest/units.test.mjs"], False)[0] == ("build", "deployment", "server", "browser")
    for path in ("server/auth.mjs", "server/store.mjs", "server/feed.mjs", "server/company-reports.mjs"):
        assert select([path], False)[0] == ("build", "web", "deployment", "server", "assembled")
    assert select(["server/auth.mjs", "deploy/frontend/worker.mjs"], False)[0] == ("build", "web", "deployment", "server", "browser")
    for path in ("server/geonames-country-codes.mjs", "server/geonames-country-codes.d.mts",
                 "server/hiring-wire-phrase.mjs", "server/hiring-wire-phrase.d.mts"):
        assert select([path], False)[0] == FULL_SUITES
    for suites in IMPACT.values():
        if "deployment" in suites:
            assert "build" in suites and suites.index("build") < suites.index("deployment")
    for invalid in (("deployment",), ("deployment", "build")):
        try:
            run_suites(invalid)
        except ValueError as error:
            assert "production build first" in str(error)
        else:
            raise AssertionError("Deployment without an earlier build must fail CI")
    browser_pr_paths = [
        ".gitignore", "package.json", "package-lock.json", "playwright.config.mjs",
        "vite.config.ts", "tsconfig.json", "tests/browser/flows.spec.mjs",
    ]
    assert {classify(path) for path in browser_pr_paths} == {"tooling", "web"}
    assert select(browser_pr_paths, False)[0] == FULL_SUITES
    assert select(["server/auth.mjs", "web/src/app/App.tsx"], False)[0] == FULL_SUITES
    registered = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]
    assert required_commands(SUITES, registered)[-1] == "test:assembled"
    assert required_commands(("server",), {"test:server": "node scripts/test-server.mjs"}) == ("test:server",)
    try:
        required_commands(("server",), {})
    except ValueError:
        pass
    else:
        raise AssertionError("An unregistered selected suite must fail CI")
    body = "\n".join(f"- [x] {guideline} Rule — N/A: no behavior in this guide" for guideline in sorted(GUIDELINES))
    validate_pr_body(body)
    linked = body.replace(
        "Q9 Rule — N/A: no behavior in this guide",
        "Q9 Rule — Applied: dependency decision is in the [workflow issue](https://github.com/colophon-group/justup/issues/18)",
    )
    validate_pr_body(linked)
    try:
        validate_pr_body(body + "\n- [x] Q11 Rule — N/A: no behavior in this guide")
    except ValueError as error:
        assert "Unexpected or repeated" in str(error)
    else:
        raise AssertionError("A retired checklist item must fail validation")
    try:
        validate_pr_body(body.replace("[x] Q1", "[ ] Q1"))
    except ValueError:
        pass
    else:
        raise AssertionError("An unchecked guideline must fail validation")
    try:
        validate_pr_body(body.replace("N/A: no behavior in this guide", "Applied: [explanation or evidence]", 1))
    except ValueError:
        pass
    else:
        raise AssertionError("A template placeholder must fail validation")
    print("CI selection and checklist self-tests passed.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    run_command = subparsers.add_parser("run")
    run_command.add_argument("--event", type=Path, required=True)
    subparsers.add_parser("selftest")
    subparsers.add_parser("full")
    args = parser.parse_args()
    try:
        if args.command == "selftest":
            selftest()
        elif args.command == "full":
            run_full()
        else:
            run_pr(args.event)
    except (ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"CI / decision failed: {error}", file=sys.stderr)
        append_summary([f"- Result: failed — {error}"])
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
