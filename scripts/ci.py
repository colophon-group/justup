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
    # The web contract suite checks that every message is used, also by the edge Worker.
    "deployment": ("build", "web", "deployment", "server", "browser"),
    "tooling": FULL_SUITES,
    "unknown": FULL_SUITES,
}
# The files that scripts/test-*.mjs and playwright.config.mjs find. A test anywhere else would never run.
TEST_FILE = re.compile(r"\.(?:test|spec)\.\w+$")
FOUND_TEST = re.compile(r"(?:(?:server|deploy)/.+\.test\.mjs|web/src/.+\.test\.ts|tests/browser/.+\.spec\.mjs)")
# Each job runs on its own machine. The browser jobs divide the spec files that Playwright runs by default:
# the assembled journeys, the specs listed here, and every remaining spec, so a new file always runs.
NODE_JOB = "node"
SPECS = "tests/browser"
BROWSER_ONE_SPECS = ("company-globe", "display-face", "flows", "hiring-wire", "hydration", "interface-locales", "live-results",
                     "new-search-tab", "policies", "public-documents", "public-locale-precedence", "results-access", "settings")
BROWSER_JOBS = ("browser-assembled", "browser-one", "browser-two")
# What a draft runs of its selection, in about a minute.
DRAFT_SUITES = ("typecheck",)
# In ci.yml, the event of a label that must not start, cancel or decide anything.
OTHER_LABEL = "github.event.action == 'labeled' && github.event.label.name != 'full-ci'"


def validate_branch_name(name: str) -> None:
    if not WORK_BRANCH.fullmatch(name):
        raise ValueError(
            "Name the branch for the work: work/<semantic-slug>. "
            "Do not use a contributor or agent prefix."
        )


def run(*command: str, capture: bool = False) -> str:
    result = subprocess.run(command, cwd=ROOT, text=True, capture_output=capture)
    if result.returncode and capture:
        print(result.stdout + result.stderr, file=sys.stderr)
    result.check_returncode()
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
    if path.endswith(".md") and path.startswith(("apps/", "src/", "web/", "server/", "shared/")):
        return "docs"
    if path.startswith("deploy/") or (path.startswith("scripts/frontend-") and path.endswith(".mjs")):
        return "deployment"
    if path in {"scripts/ci.py", "scripts/test-server.mjs", "scripts/test-deployment.mjs", "scripts/test-web.mjs", ".gitignore", ".github/CODEOWNERS"} or path.startswith(".github/workflows/"):
        return "tooling"
    if path in {"package.json", "package-lock.json", "npm-shrinkwrap.json", "vite.config.ts", "tsconfig.json"}:
        return "tooling"
    if path.startswith(("web/", "tests/browser/", "src/public/")):
        return "web"
    if path.startswith("shared/"):
        return "shared"
    if path.startswith("server/"):
        return "server"
    if path.startswith(("vite.config.", "tsconfig")) or path.startswith("playwright.config."):
        return "tooling"
    return "unknown"


def select(paths: list[str], full_override: bool, draft: bool = False) -> tuple[tuple[str, ...], str]:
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
    if draft and not full_override:
        return tuple(suite for suite in selected if suite in DRAFT_SUITES), f"quick checks of a draft; {reason}"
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


def append_summary(lines: list[str]) -> None:
    target = os.getenv("GITHUB_STEP_SUMMARY")
    if target:
        with open(target, "a", encoding="utf-8") as file:
            file.write("\n".join(lines) + "\n")


def spec_files(directory: Path = ROOT) -> set[str]:
    """Return the specs a default run includes; playwright.config.mjs keeps deployed.spec.mjs for deployed URLs."""
    return {path.relative_to(directory).as_posix() for path in (directory / SPECS).rglob("*.spec.mjs")
            if path.name != "deployed.spec.mjs"}


def check_test_locations(paths: list[str]) -> None:
    lost = [path for path in paths if TEST_FILE.search(path) and not FOUND_TEST.fullmatch(path)]
    if lost:
        raise ValueError("No suite runs these test files; move them to a folder and extension that one does: " + ", ".join(lost))


def browser_jobs(specs: set[str]) -> dict[str, tuple[str, ...]]:
    assembled = {path for path in specs if path.startswith(f"{SPECS}/assembled-")}
    one = {f"{SPECS}/{name}.spec.mjs" for name in BROWSER_ONE_SPECS}
    return {name: tuple(sorted(files)) for name, files in zip(BROWSER_JOBS, (assembled, one, specs - assembled - one))}


def check_browser_jobs(specs: set[str], jobs: dict[str, tuple[str, ...]]) -> None:
    """Fail unless every spec is in exactly one job and every job has specs."""
    assigned = [path for files in jobs.values() for path in files]
    wrong = sorted(path for path in specs | set(assigned) if path not in specs or assigned.count(path) != 1)
    if wrong:
        raise ValueError("Each existing spec belongs in exactly one browser job: " + ", ".join(wrong))
    if not all(jobs.values()):
        raise ValueError("A browser job has no specs.")


def listed_specs(files: tuple[str, ...] = ()) -> set[str]:
    """Ask Playwright which spec files a run with these arguments includes."""
    report = json.loads(run(str(ROOT / "node_modules/.bin/playwright"), "test", "--list", "--reporter=json", *files, capture=True))
    return {f"{SPECS}/{suite['file']}" for suite in report["suites"]}


def plan_jobs(selected: tuple[str, ...]) -> list[str]:
    if any(suite not in SUITES for suite in selected):
        raise ValueError("CI selected an unrecognized runtime suite.")
    jobs = [NODE_JOB] if set(selected) - {"browser", "assembled"} else []
    if "browser" in selected:
        jobs.extend(BROWSER_JOBS)
    elif "assembled" in selected:
        jobs.append("browser-assembled")
    return jobs


def plan_pr(event_path: Path, output: Path) -> None:
    pr = json.loads(event_path.read_text(encoding="utf-8"))["pull_request"]
    base, head = pr["base"]["sha"], pr["head"]["sha"]
    validate_branch_name(pr["head"]["ref"])
    paths = changed_paths(base, head)
    if run("git", "rev-parse", "HEAD^2", capture=True).strip() != head:
        raise ValueError("The checkout is not the merge of this pull request's head.")
    full_override = any(label.get("name") == "full-ci" for label in pr.get("labels", []))
    draft = is_draft(pr)
    selected, reason = select(paths, full_override, draft)
    jobs = plan_jobs(selected)
    summary = ["### CI selection", f"- Target: `{pr['base']['ref']}`", f"- Reason: {reason}", "- Changed paths:"]
    summary.extend(f"  - `{path}` ({classify(path)})" for path in paths)
    summary.append("- Selected suites: " + (", ".join(selected) if selected else "policy and links only"))
    summary.append("- Jobs: " + (", ".join(jobs) if jobs else "none; guides and templates only"))
    append_summary(summary)
    print("\n".join(summary))

    if (ROOT / "prototype").exists():
        raise ValueError("Remove the legacy browser directory; only the built web application may remain.")
    run("git", "diff", "--check", f"{base}...{head}", capture=True)
    links = check_local_links()
    guides = check_guidebook()
    check_test_locations(run("git", "ls-files", capture=True).splitlines())
    print(f"Checked {links} local Markdown links and {guides} indexed guides.")
    selftest()
    with output.open("a", encoding="utf-8") as file:
        file.write(f"suites={','.join(selected)}\njobs={json.dumps(jobs)}\nready={json.dumps(not draft)}\n")


def is_draft(pr: dict) -> bool:
    """Only a clear statement that the pull request is no draft counts as one."""
    return pr.get("draft") is not False


def decide(needs: dict, draft: bool) -> str:
    """Accept only a ready pull request whose plan, release build and selected jobs all succeeded; raise for every other outcome.

    The run has to be planned for a ready pull request, and the pull request has to be ready now. A re-run keeps its
    first event, so either alone would let the quick checks of a draft, or a run from before it became one, count.
    """
    if needs["plan"]["result"] != "success":
        raise ValueError(f"The plan job ended in {needs['plan']['result']}.")
    if draft:
        raise ValueError("The pull request is a draft. Mark it ready to start a complete run.")
    if needs["plan"]["outputs"].get("ready") != "true":
        raise ValueError("This run was planned for a draft. Marking the pull request ready started another one; push again if it did not.")
    jobs = json.loads(needs["plan"]["outputs"].get("jobs") or "null")
    known = (NODE_JOB, *BROWSER_JOBS)
    if not isinstance(jobs, list) or any(job not in known for job in jobs):
        raise ValueError("The plan job did not report which jobs it selected.")
    # GitHub skips the matrix only when the plan selects no job; its result is success only if every job succeeded.
    expected, result = "success" if jobs else "skipped", needs["suites"]["result"]
    if result != expected:
        raise ValueError(f"The suite jobs ended in {result}; expected {expected} for: {', '.join(jobs) or 'no jobs'}.")
    if needs["release"]["result"] != "success":
        raise ValueError(f"The release build ended in {needs['release']['result']}.")
    return f"The release build and every selected job succeeded: {', '.join(jobs)}." if jobs else "The release build succeeded; no suite was needed: guides and templates only."


def decide_pr(event_path: Path) -> None:
    event = json.loads(event_path.read_text(encoding="utf-8"))
    # A re-run keeps its original event, so read the draft state and the description as they are now.
    pr = json.loads(run("gh", "api", f"repos/{event['repository']['full_name']}/pulls/{event['pull_request']['number']}", capture=True))
    result = decide(json.loads(os.environ["NEEDS"]), is_draft(pr))
    validate_pr_body(pr["body"])
    print(result)
    append_summary([f"- Result: {result}"])


def run_job(job: str, selected: tuple[str, ...]) -> None:
    if job not in plan_jobs(selected):
        raise ValueError(f"The selected suites do not include the job {job}.")
    if job == NODE_JOB:
        run_suites(tuple(suite for suite in selected if suite not in {"browser", "assembled"}))
        return
    specs = spec_files()
    jobs = browser_jobs(specs)
    check_browser_jobs(specs, jobs)
    install(browser=True)
    # Playwright loads each spec to list it, and the assembled specs import the built Worker.
    run_step("build", "build")
    if listed_specs() != specs or listed_specs(jobs[job]) != set(jobs[job]):
        raise ValueError("Playwright's spec files differ from the files assigned to the browser jobs.")
    run_step(job, "test:browser", "--", *jobs[job])


def install(browser: bool) -> None:
    started = time.monotonic()
    run("npm", "ci")
    append_summary([f"- Dependency installation: {time.monotonic() - started:.2f}s."])
    if browser:
        started = time.monotonic()
        run(str(ROOT / "node_modules/.bin/playwright"), "install", "--with-deps", "--only-shell", "chromium")
        append_summary([f"- Browser installation: {time.monotonic() - started:.2f}s."])


def run_step(name: str, *command: str) -> None:
    started = time.monotonic()
    try:
        run("npm", "run", *command)
    except subprocess.CalledProcessError:
        append_summary([f"- {name}: failed after {time.monotonic() - started:.2f}s."])
        raise
    append_summary([f"- {name}: passed in {time.monotonic() - started:.2f}s; test files appear in the runner log."])


def run_suites(selected: tuple[str, ...]) -> None:
    if not selected or any(suite not in SUITES for suite in selected):
        raise ValueError("CI selected an empty or unrecognized runtime suite set.")
    if "deployment" in selected and ("build" not in selected or selected.index("build") > selected.index("deployment")):
        raise ValueError("Deployment contracts require the production build first.")
    package = ROOT / "package.json"
    if not package.is_file() or not (ROOT / "package-lock.json").is_file():
        raise ValueError("Selected suites require package.json and package-lock.json.")
    commands = required_commands(selected, json.loads(package.read_text(encoding="utf-8")).get("scripts", {}))
    install(browser="browser" in selected)
    for suite, command in zip(selected, commands):
        run_step(suite, command)


def required_commands(selected: tuple[str, ...], scripts: dict[str, str]) -> tuple[str, ...]:
    commands = tuple(suite if suite in {"typecheck", "build"} else f"test:{suite}" for suite in selected)
    for command in commands:
        if command not in scripts:
            raise ValueError(f"Selected suite is missing {command}; CI cannot report success.")
    return commands


def run_full() -> None:
    append_summary(["### Full suite", "- Source: checked-out commit.", "- Selected suites: " + ", ".join(FULL_SUITES)])
    selftest()
    run_suites(FULL_SUITES)


def rejects(action, *arguments) -> str:
    try:
        action(*arguments)
    except ValueError as error:
        return str(error)
    raise AssertionError(f"{action.__name__} accepted {arguments}")


def selftest_browser_jobs() -> None:
    specs = spec_files()
    jobs = browser_jobs(specs)
    check_browser_jobs(specs, jobs)
    new = f"{SPECS}/brand-new.spec.mjs"
    assert new in browser_jobs(specs | {new})["browser-two"]
    listed = f"{SPECS}/{BROWSER_ONE_SPECS[0]}.spec.mjs"
    assert new in rejects(check_browser_jobs, specs | {new}, jobs)
    assert listed in rejects(check_browser_jobs, specs, {**jobs, "browser-two": (*jobs["browser-two"], listed)})
    assert listed in rejects(check_browser_jobs, specs - {listed}, browser_jobs(specs - {listed}))
    assert "no specs" in rejects(check_browser_jobs, specs - set(jobs["browser-assembled"]), browser_jobs(specs - set(jobs["browser-assembled"])))
    assert plan_jobs(select(["docs/product.md"], False)[0]) == []
    assert plan_jobs(select(["server/auth.mjs"], False)[0]) == [NODE_JOB, "browser-assembled"]
    assert plan_jobs(select(["web/src/app/App.tsx"], False)[0]) == [NODE_JOB, *BROWSER_JOBS]
    assert plan_jobs(FULL_SUITES) == [NODE_JOB, *BROWSER_JOBS]
    rejects(plan_jobs, ("unregistered",))
    rejects(run_job, "browser-two", select(["server/auth.mjs"], False)[0])


def selftest_test_locations() -> None:
    check_test_locations(["server/auth.test.mjs", "server/evals/cases.test.mjs", "deploy/release/build.test.mjs", "web/src/api/decode.test.ts",
                          "tests/browser/flows.spec.mjs", "tests/browser/api-fixture.mjs", "docs/testing.md"])
    for path in ("tests/api/example.test.mjs", "scripts/example.test.mjs", "shared/example.test.mjs", "server/auth.test.ts",
                 "web/src/app/App.test.tsx", "web/policies/content.test.ts", "tests/browser/flows.test.mjs", "tests/browser/flows.spec.ts"):
        assert path in rejects(check_test_locations, ["server/auth.test.mjs", path])


def selftest_decision() -> None:
    def needs(plan: str, suites: str, jobs: str | None, ready: str | None = "true", release: str = "success") -> dict:
        outputs = {name: value for name, value in (("jobs", jobs), ("ready", ready)) if value is not None}
        return {"plan": {"result": plan, "outputs": outputs}, "suites": {"result": suites, "outputs": {}},
                "release": {"result": release, "outputs": {}}}

    selected = json.dumps([NODE_JOB, *BROWSER_JOBS])
    outcomes = ("success", "failure", "cancelled", "skipped")
    accepted = [(plan, suites, jobs) for plan in outcomes for suites in outcomes for jobs in (selected, "[]")
                if accepts(needs(plan, suites, jobs))]
    # A docs-only change selects no job, and then the skipped matrix is the only good outcome.
    assert accepted == [("success", "success", selected), ("success", "skipped", "[]")]
    for release in outcomes[1:]:
        rejects(decide, needs("success", "success", selected, release=release), False)
        rejects(decide, needs("success", "skipped", "[]", release=release), False)
    for jobs in (None, "", "null", "{}", '["unregistered"]'):
        for suites in outcomes:
            rejects(decide, needs("success", suites, jobs), False)

    # Neither the quick checks of a draft nor its full-ci run ever pass: not while it is a draft, and not in a re-run
    # after it was marked ready without a new commit. A complete run does not pass while the pull request is a draft.
    for suites in outcomes:
        for jobs in (selected, json.dumps([NODE_JOB]), "[]"):
            for ready in ("false", "", None):
                assert not accepts(needs("success", suites, jobs, ready), True)
                assert not accepts(needs("success", suites, jobs, ready), False)
            assert not accepts(needs("success", suites, jobs), True)
    assert [is_draft(pr) for pr in ({"draft": False}, {"draft": True}, {"draft": None}, {})] == [False, True, True, True]


def selftest_drafts() -> None:
    web, server, guide = ["web/src/app/App.tsx"], ["server/auth.mjs"], ["docs/product.md"]
    assert select(web, False, True)[0] == ("typecheck",)
    assert plan_jobs(select(web, False, True)[0]) == [NODE_JOB]
    assert plan_jobs(select(server, False, True)[0]) == plan_jobs(select(guide, False, True)[0]) == []
    assert select(guide, True, True)[0] == FULL_SUITES
    # The decision may be skipped only for another label, and then it does not have the name of the required check.
    workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    decision = workflow[workflow.index("\n  decision:\n"):]
    assert f"\n    name: ${{{{ ({OTHER_LABEL}) && 'Label without effect' || 'CI / decision' }}}}\n" in decision
    assert f"\n    if: ${{{{ always() && !({OTHER_LABEL}) }}}}\n" in decision
    assert f"\n    if: ${{{{ !({OTHER_LABEL}) }}}}\n" in workflow
    assert f"${{{{ ({OTHER_LABEL}) && format('-{{0}}', github.run_id) || '' }}}}\n  cancel-in-progress: true\n" in workflow
    assert "\n    if: needs.plan.outputs.ready == 'true'\n    uses: ./.github/workflows/release-build.yml\n" in workflow
    for event in ("opened", "reopened", "synchronize", "ready_for_review", "converted_to_draft", "labeled"):
        assert f"\n      - {event}\n" in workflow, event


def accepts(needs: dict, draft: bool = False) -> bool:
    try:
        return bool(decide(needs, draft))
    except ValueError:
        return False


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
    assert select(["deploy/frontend/worker.mjs"], False)[0] == ("build", "web", "deployment", "server", "browser")
    assert select(["scripts/frontend-smoke.mjs"], False)[0] == ("build", "web", "deployment", "server", "browser")
    assert select(["new-server/runtime.go"], False) == (FULL_SUITES, "unrecognized path requires the full suite")
    assert select(["web/src/app/App.tsx"], True) == (FULL_SUITES, "full-ci label requested every available suite")
    assert select(["web/public/privacy.html", "web/policies/policies.css"], False)[0] == ("typecheck", "build", "web", "deployment", "browser")
    assert select(["docs/product.md"], True)[0] == FULL_SUITES
    for path in (".github/workflows/ci.yml", ".github/workflows/full-suite.yml", ".github/workflows/pull-request-text.yml"):
        assert select([path], False)[0] == FULL_SUITES
    assert classify("scripts/unregistered.mjs") == "unknown"
    assert classify("scripts/test-server.mjs") == "tooling"
    assert classify("scripts/test-web.mjs") == "tooling"
    assert select(["web/src/api/client.ts", "web/src/app/App.tsx", "web/src/styles/index.css"], False)[0] == ("typecheck", "build", "web", "deployment", "browser")
    assert select(["vite.config.ts", "tsconfig.json"], False)[0] == FULL_SUITES
    assert classify("web/README.md") == "docs"
    assert select(["deploy/ingest/justup-ingest.service", "deploy/ingest/units.test.mjs"], False)[0] == ("build", "web", "deployment", "server", "browser")
    for path in ("server/auth.mjs", "server/store.mjs", "server/feed.mjs", "server/company-reports.mjs"):
        assert select([path], False)[0] == ("build", "web", "deployment", "server", "assembled")
    assert select(["server/auth.mjs", "deploy/frontend/worker.mjs"], False)[0] == ("build", "web", "deployment", "server", "browser")
    for path in ("shared/geonames-country-codes.mjs", "shared/geonames-country-codes.d.mts"):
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
    selftest_test_locations()
    selftest_browser_jobs()
    selftest_decision()
    selftest_drafts()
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
    plan = subparsers.add_parser("plan", help="check the pull request and select its jobs")
    plan.add_argument("--event", type=Path, required=True)
    plan.add_argument("--output", type=Path, required=True)
    job = subparsers.add_parser("job", help="run one selected job")
    job.add_argument("name")
    job.add_argument("--suites", required=True)
    for name, purpose in (("decide", "accept or reject the finished jobs"), ("text", "check the pull request description")):
        subparsers.add_parser(name, help=purpose).add_argument("--event", type=Path, required=True)
    subparsers.add_parser("selftest")
    subparsers.add_parser("full")
    args = parser.parse_args()
    try:
        if args.command == "selftest":
            selftest()
        elif args.command == "full":
            run_full()
        elif args.command == "plan":
            plan_pr(args.event, args.output)
        elif args.command == "job":
            run_job(args.name, tuple(args.suites.split(",")))
        elif args.command == "text":
            validate_pr_body(json.loads(args.event.read_text(encoding="utf-8"))["pull_request"]["body"])
        else:
            decide_pr(args.event)
    except (ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"CI failed: {error}", file=sys.stderr)
        append_summary([f"- Result: failed — {error}"])
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
