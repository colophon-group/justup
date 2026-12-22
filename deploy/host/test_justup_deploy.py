"""Deployments against a temporary root with a recording service manager. Run by host.test.mjs, which builds the releases."""
import datetime
import gzip
import hashlib
import http.client
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import tracemalloc
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
BUILDS = {kind: (Path(archive), build, notices) for kind, (archive, build, notices) in json.loads(os.environ["JUSTUP_TEST_RELEASES"]).items()}
RELEASES = [BUILDS[kind][:2] for kind in ("first", "second")]
loader = importlib.machinery.SourceFileLoader("justup_deploy", str(HERE / "justup-deploy"))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_loader("justup_deploy", loader)
tool = importlib.util.module_from_spec(spec)
loader.exec_module(tool)

ORIGIN = "https://site.example.test"
# Every switch on, as config.mjs writes it, with the notices of the first release approved.
CONFIG = {name: content.encode() for name, content in json.loads(os.environ["JUSTUP_TEST_CONFIG"]).items()}


def replaced(file, old, new):
    content = CONFIG[file].decode()
    assert old in content, old
    return {**CONFIG, file: content.replace(old, new).encode()}


def approving(kind):
    return replaced("api.env", BUILDS["first"][2], BUILDS[kind][2])


def request(archive, config=None, extra=()):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w") as outer:
        entries = [(f"config/{name}", content) for name, content in (CONFIG if config is None else config).items()]
        for name, content in [*entries, *extra, ("justup-release.tar.gz", archive)]:
            member = tarfile.TarInfo(name)
            member.size = len(content)
            outer.addfile(member, io.BytesIO(content))
    output.seek(0)
    return output


class DeployTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="justup-host-"))
        self.addCleanup(shutil.rmtree, self.root)
        self.commands, self.broken, self.free, self.ticks = [], set(), 20 * 1000**3, 0
        self.old_logs, self.dead_units, self.version_error = "", set(), None
        (self.root / "etc/systemd/system").mkdir(parents=True)
        (self.root / "var/lib").mkdir(parents=True)
        (self.root / "var/lib/justup-preview.disk").touch()
        self.host = self.make_host()

    def make_host(self, **options):
        host = tool.Host(root=self.root, run=self.run_command, version=self.version, free=lambda path: self.free,
                         chown=lambda *args: None, mounted=lambda path: True, clock=self.clock, health_seconds=0, **options)
        host.group = lambda name: os.getgid()
        host.account = lambda name: (os.getuid(), os.getgid())
        return host

    def clock(self):
        self.ticks += 1
        return datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=self.ticks)

    def run_command(self, *command, stdin=""):
        self.commands.append(command)
        if command[0] == "journalctl":
            return self.old_logs
        # Like the real one: several units are active when any one of them is.
        if command[1] == "is-active" and self.dead_units.issuperset(command[2:]):
            raise subprocess.CalledProcessError(3, command, output="inactive\n")
        return "active\n"

    def version(self, slot):
        if self.version_error:
            raise self.version_error
        release = json.loads((slot / "release.json").read_text())
        running = json.loads((self.host.link("current") / "release.json").read_text())
        self.assertEqual(release["buildId"], running["buildId"])
        return {"sourceCommit": release["sourceSha"], "buildIdentity": release["buildId"], "runner": {"ready": release["buildId"] not in self.broken}}

    def install(self, index=0):
        archive, build = RELEASES[index]
        directory = Path(tempfile.mkdtemp(prefix="release-", dir=self.root))
        with tarfile.open(archive) as opened:
            opened.extractall(directory, filter="data")
        return self.host.install(str(directory), build)

    def deploy(self, index=0, **options):
        archive, build = RELEASES[index]
        return tool.handle(self.host, [], f"deploy {build}", request(archive.read_bytes(), **options))

    def slots(self):
        return sorted(path.name for path in (self.root / "srv/justup_preview/releases").iterdir())

    def test_install_places_units_and_starts_only_the_volume(self):
        self.install()
        for name in tool.UNITS:
            self.assertTrue((self.root / "etc/systemd/system" / name).is_file(), name)
        self.assertEqual((self.root / "etc/sudoers.d/justup-deploy").stat().st_mode & 0o7777, 0o440)
        self.assertEqual((self.root / "usr/local/sbin/justup-deploy").stat().st_mode & 0o7777, 0o755)
        volume = self.root / "srv/justup_preview"
        self.assertEqual((volume / "state").stat().st_mode & 0o777, 0o770)
        self.assertEqual([command[2:] for command in self.commands if command[:2] == ("systemctl", "start")], [(tool.MOUNT,)])

    def test_install_refuses_an_earlier_installation_and_leaves_it(self):
        old = self.root / "etc/systemd/system/justup-preview-model.service"
        old.write_text("[Service]\n")
        with self.assertRaisesRegex(tool.Refused, "justup-preview-model.service"):
            self.install()
        self.assertTrue(old.exists())
        self.assertEqual(self.commands, [])

    def test_deploy_activates_a_release_with_its_identity_and_configuration(self):
        self.install()
        status = self.deploy()
        archive, build = RELEASES[0]
        self.assertEqual(status["current"]["buildId"], build)
        self.assertIsNone(status["previous"])
        slot = self.root / "srv/justup_preview/releases" / status["current"]["slot"]
        identity = (slot / "identity.env").read_text()
        self.assertIn(f"JUSTUP_BUILD_ID={build}\n", identity)
        self.assertIn(f"JUSTUP_RUNNER_CONFIG=/srv/justup_preview/releases/{slot.name}/config/runner.json\n", identity)
        self.assertEqual((slot / "config/api.env").stat().st_mode & 0o777, 0o600)
        self.assertEqual((slot / "config/runner.json").stat().st_mode & 0o777, 0o640)
        with tarfile.open(archive) as opened:
            for member in opened:
                stored = slot / member.name
                self.assertEqual(stored.read_bytes(), opened.extractfile(member).read(), member.name)
                self.assertEqual(stored.stat().st_mode & 0o7777, member.mode, member.name)

    def test_every_service_command_names_only_justup_units(self):
        self.install()
        self.deploy(0)
        self.deploy(1)
        tool.handle(self.host, [], "rollback", None)
        used = [command for command in self.commands if command[0] == "systemctl"]
        self.assertTrue(used)
        for command in used:
            self.assertLessEqual(set(command[2:]), tool.MANAGED)
        self.assertEqual({command[0] for command in self.commands}, {"systemctl", "visudo", "systemd-sysusers", "journalctl"})

    def test_rollback_returns_to_the_previous_release(self):
        self.install()
        self.deploy(0)
        self.deploy(1)
        status = tool.handle(self.host, [], "rollback", None)
        self.assertEqual((status["current"]["buildId"], status["previous"]["buildId"]), (RELEASES[0][1], RELEASES[1][1]))

    def test_an_unhealthy_release_gives_way_to_the_one_before(self):
        self.install()
        self.deploy(0)
        self.broken.add(RELEASES[1][1])
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.deploy(1)
        self.assertEqual(self.host.status()["current"]["buildId"], RELEASES[0][1])
        self.assertEqual(len(self.slots()), 1)

    def test_a_first_release_that_is_unhealthy_is_stopped(self):
        self.install()
        self.broken.add(RELEASES[0][1])
        with self.assertRaisesRegex(tool.Refused, "Justup is stopped"):
            self.deploy(0)
        self.assertIsNone(self.host.link("current"))
        self.assertEqual(self.commands[-1], ("systemctl", "stop", *tool.INGEST, *tool.SERVICES))
        self.assertFalse(self.host.activating())
        self.assertEqual(self.slots(), [])

    def test_the_root_disk_floor_stops_a_deployment_before_it_reads_anything(self):
        self.install()
        self.free = tool.ROOT_DISK_FLOOR - 1
        stream = request(RELEASES[0][0].read_bytes())
        with self.assertRaisesRegex(tool.Refused, "5.0 GB free; a deployment needs 5 GB"):
            tool.handle(self.host, [], f"deploy {RELEASES[0][1]}", stream)
        self.assertEqual(stream.tell(), 0)
        self.free = tool.ROOT_DISK_FLOOR
        self.deploy()

    def test_an_unmounted_volume_is_refused(self):
        self.install()
        self.host.mounted = lambda path: False
        with self.assertRaisesRegex(tool.Refused, "not mounted"):
            self.deploy()

    def test_bad_requests_leave_no_release(self):
        self.install()
        self.commands.clear()
        archive, build = RELEASES[0]
        cases = {
            "manifest does not match": lambda: tool.handle(self.host, [], f"deploy {'a' * 64}", request(archive.read_bytes())),
            "tunnel.env is missing": lambda: self.deploy(config={name: value for name, value in CONFIG.items() if name != "tunnel.env"}),
            "JUSTUP_BUILD_ID is not a setting of api.env": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + f"JUSTUP_BUILD_ID={build}\n".encode()}),
            "JUSTUP_POLICY_ASSET_PROOF is not a setting of api.env": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + b"JUSTUP_POLICY_ASSET_PROOF={}\n"}),
            "has a line that is not a setting": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + b"export X=1\n"}),
            "Unexpected entry in the request: ../escape": lambda: self.deploy(extra=[("../escape", b"")]),
            "other is not a configuration file": lambda: self.deploy(extra=[("config/other", b"")]),
            "could not be stored|lacks files|ends early": lambda: tool.handle(self.host, [], f"deploy {build}", request(archive.read_bytes()[:-2000])),
        }
        for message, act in cases.items():
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message):
                act()
        self.assertEqual(self.slots(), [])
        self.assertEqual(self.commands, [])

    def test_a_configuration_with_a_missing_or_unknown_setting_is_refused_before_anything_changes(self):
        self.install()
        self.deploy(0)
        slots = self.slots()
        self.commands.clear()
        runner = json.loads(CONFIG["runner.json"])
        without = lambda section, key: {**CONFIG, "runner.json": json.dumps({**runner, section: {name: value for name, value in runner[section].items() if name != key}}).encode()}
        edited = lambda **change: {**CONFIG, "runner.json": json.dumps({**runner, **change}).encode()}
        cases = {
            ": JUSTUP_CSRF_SECRET is missing in api.env$": replaced("api.env", "JUSTUP_CSRF_SECRET=", "# "),
            "JUSTUP_CSRF_SECRT is not a setting of api.env, JUSTUP_CSRF_SECRET is missing": replaced("api.env", "JUSTUP_CSRF_SECRET=", "JUSTUP_CSRF_SECRT="),
            "TUNNEL_TOKEN is missing in tunnel.env": {**CONFIG, "tunnel.env": b"TUNNEL_TOKEN=\n"},
            "ANTHROPIC_API_KEY is missing in runner.env": replaced("runner.env", "ANTHROPIC_API_KEY=", "# "),
            "JUSTUP_MAIL_MAX_DAILY is missing in runner.json": without("signInMail", "maxDaily"),
            "JUSTUP_SIGN_IN_CODE_KEY is missing in runner.json, JUSTUP_SIGN_IN_RESEND_API_KEY is missing in runner.json": {**CONFIG, "runner.json": json.dumps({key: value for key, value in runner.items() if key != "signInMail"}).encode()},
            "JUSTUP_STRIPE_TEST_BILLING_ENABLED is missing in runner.json": {**CONFIG, "runner.json": json.dumps({key: value for key, value in runner.items() if key != "stripeBilling"}).encode()},
            "matching is not a setting of runner.json": edited(matching={}),
            "stripeBilling.apikey is not a setting of runner.json": edited(stripeBilling={**runner["stripeBilling"], "apikey": "x"}),
            "dbPath in runner.json is not the one": edited(dbPath="/tmp/x"),
            "runner.json is not a JSON object": {**CONFIG, "runner.json": b"[]"},
        }
        secrets = [line.partition("=")[2] for line in CONFIG["api.env"].decode().splitlines() if "SECRET=" in line]
        for message, config in cases.items():
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message) as caught:
                self.deploy(1, config=config)
            self.assertFalse([secret for secret in secrets if secret in str(caught.exception)])
        self.assertEqual(self.slots(), slots)
        self.assertEqual([command for command in self.commands if command[0] == "systemctl"], [])

    def test_what_is_off_needs_no_settings(self):
        self.install()
        off = "\n".join(line.replace("=true", "=false") if not line.startswith("JUSTUP_POLICIES") else line for line in CONFIG["api.env"].decode().splitlines()
                        if not line.startswith(("JUSTUP_STRIPE_TEST_A", "JUSTUP_STRIPE_TEST_O", "JUSTUP_STRIPE_TEST_P", "JUSTUP_STRIPE_TEST_W")))
        runner = json.loads(CONFIG["runner.json"])
        self.deploy(0, config={**CONFIG, "api.env": f"{off}\n".encode(), "runner.env": b"", "runner.json": json.dumps({key: runner[key] for key in ("dbPath", "sharedState", "signInMail")}).encode()})

    def deploy_kind(self, kind, **options):
        archive, build, _ = BUILDS[kind]
        return tool.handle(self.host, [], f"deploy {build}", request(archive.read_bytes(), **options))

    def active_proof(self):
        identity = (self.host.link("current") / "identity.env").read_text()
        lines = [line for line in identity.splitlines() if line.startswith("JUSTUP_POLICY_ASSET_PROOF=")]
        self.assertEqual(len(lines), 1)
        return json.loads(lines[0].partition("=")[2])

    def test_a_release_brings_its_own_proof_and_a_rollback_returns_the_old_one(self):
        self.install()
        self.deploy(0)
        first = self.active_proof()
        self.assertEqual((first["origin"], first["sourceCommit"]), (ORIGIN, "a" * 40))
        self.assertEqual(set(first), {"origin", "sourceCommit", "assetsSha256", "locales"})
        # New notices need a new approval; the old release keeps the one it was deployed with.
        with self.assertRaisesRegex(tool.Refused, f"not the approved ones.*JUSTUP_NOTICES_SHA256 to {BUILDS['changed'][2]}"):
            self.deploy_kind("changed")
        self.assertEqual(self.active_proof(), first)
        self.deploy_kind("changed", config=approving("changed"))
        self.assertEqual(self.active_proof()["sourceCommit"], "c" * 40)
        self.assertNotEqual(self.active_proof()["locales"], first["locales"])
        tool.handle(self.host, [], "rollback", None)
        self.assertEqual(self.active_proof(), first)

    def request_open(self, build):
        return tool.handle(self.host, [], f"open {build}", None)

    def runs_open(self):
        return tool.CLOSED not in (self.host.link("current") / "identity.env").read_text()

    def test_new_notices_wait_for_the_site_and_unchanged_ones_do_not(self):
        self.install()
        # The first release: no site serves its notices yet.
        self.assertEqual(self.deploy(0)["open"], False)
        self.assertFalse(self.runs_open())
        # An update before the site was checked still waits.
        self.assertEqual(self.deploy(1)["open"], False)
        with self.assertRaisesRegex(tool.Refused, "Only the release that runs"):
            self.request_open(RELEASES[0][1])
        self.commands.clear()
        self.assertEqual(self.request_open(RELEASES[1][1])["open"], True)
        self.assertTrue(self.runs_open())
        self.assertEqual([command for command in self.commands if command[1] == "restart"], [("systemctl", "restart", tool.SERVICES[0])])
        self.assertEqual(self.deploy(0)["open"], True)
        self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], True)
        self.assertEqual(self.deploy_kind("changed", config=approving("changed"))["open"], False)
        self.assertEqual(self.request_open(BUILDS["changed"][1])["open"], True)
        # The way back has other notices too, although this release was open before.
        self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], False)
        self.assertEqual(self.request_open(RELEASES[1][1])["open"], True)

    def test_no_deployment_or_rollback_opens_a_closed_site(self):
        self.install()
        closed = replaced("api.env", "REVIEWED=true", "REVIEWED=false")
        self.deploy(0)
        self.assertEqual(self.request_open(RELEASES[0][1])["open"], True)
        # Closed by the configuration, with the same notices: the way back to the open release stays closed.
        self.assertEqual(self.deploy(1, config=closed)["open"], False)
        self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], False)
        self.assertFalse(self.runs_open())
        self.assertEqual(self.request_open(RELEASES[0][1])["open"], True)
        # Closed by the mark, as a request to close sets it.
        self.host.set_closed(self.host.link("current"), True)
        self.assertEqual(self.host.status()["open"], False)
        self.assertEqual(self.deploy(1)["open"], False)
        self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], False)
        # A release that fails leaves the closed one closed.
        self.broken.add(RELEASES[1][1])
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.deploy(1)
        self.assertEqual(self.host.status()["open"], False)

    def test_a_failed_activation_returns_to_an_open_release_as_it_was(self):
        self.install()
        self.deploy(0)
        self.request_open(RELEASES[0][1])
        self.broken.add(BUILDS["changed"][1])
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.deploy_kind("changed", config=approving("changed"))
        self.assertEqual(self.host.status()["open"], True)

    def cut_off(self, work):
        """The host stops while a new release starts: nothing after that takes effect."""
        class Reboot(BaseException):
            pass

        def start(slot):
            self.host.set_link("current", slot)
            raise Reboot

        self.host.start, self.host.restore = start, lambda *args: None
        with self.assertRaises(Reboot):
            work()
        self.host = self.make_host()
        self.assertTrue(self.host.activating())

    def test_after_a_closed_activation_was_cut_off_nothing_returns_open(self):
        def rollback():
            self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], False)

        def failed_deployment():
            self.broken.add(RELEASES[1][1])
            with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
                self.deploy(1)

        def deployment():
            self.assertEqual(self.deploy(1)["open"], False)
            rollback()

        for way_back in (rollback, failed_deployment, deployment):
            with self.subTest(way_back.__name__):
                self.setUp()
                self.install()
                self.deploy(0)
                self.request_open(RELEASES[0][1])
                self.cut_off(lambda: self.deploy_kind("changed", config=approving("changed")))
                with self.assertRaisesRegex(tool.Refused, "cut off"):
                    self.request_open(BUILDS["changed"][1])
                way_back()
                status = self.host.status()
                self.assertEqual((status["current"]["buildId"], status["open"], status["activating"]), (RELEASES[0][1], False, False))
                self.assertEqual(self.request_open(RELEASES[0][1])["open"], True)

    def test_a_cut_off_activation_with_the_same_notices_leaves_an_open_site_open(self):
        self.install()
        self.deploy(0)
        self.request_open(RELEASES[0][1])
        self.cut_off(lambda: self.deploy(1))
        self.assertEqual(tool.handle(self.host, [], "rollback", None)["open"], True)

    def test_an_api_that_does_not_open_healthily_is_closed_again(self):
        self.install()
        self.deploy(0)
        self.broken.add(RELEASES[0][1])
        with self.assertRaisesRegex(tool.Refused, "closed again"):
            self.request_open(RELEASES[0][1])
        self.host.version = mock.Mock(side_effect=tool.Interrupted(15))
        self.assertFalse(self.runs_open())
        self.commands.clear()
        with self.assertRaises(tool.Interrupted):
            self.request_open(RELEASES[0][1])
        self.assertFalse(self.runs_open())
        self.assertEqual(self.commands, [("systemctl", "restart", tool.SERVICES[0])] * 2)

    def test_the_configuration_can_keep_the_site_closed(self):
        self.install()
        self.assertEqual(self.deploy(0, config=replaced("api.env", "REVIEWED=true", "REVIEWED=false"))["open"], False)
        with self.assertRaisesRegex(tool.Refused, "configuration keeps the site closed"):
            self.request_open(RELEASES[0][1])

    def test_a_missing_stale_or_foreign_proof_is_refused_before_anything_changes(self):
        self.install()
        self.deploy(0)
        before, slots = self.active_proof(), self.slots()
        self.commands.clear()
        for kind, message in (("missing", "has no proof"), ("stale", "does not belong"), ("foreign", "does not belong")):
            # Approving the digest of the wrong proof does not help.
            with self.subTest(kind), self.assertRaisesRegex(tool.Refused, message):
                self.deploy_kind(kind, config=approving(kind))
        self.assertEqual((self.active_proof(), self.slots()), (before, slots))
        self.assertEqual([command for command in self.commands if command[0] == "systemctl"], [])

    def test_a_release_that_is_not_on_main_is_refused(self):
        self.install()
        archive, build, _ = BUILDS["unmerged"]
        self.commands.clear()
        with self.assertRaisesRegex(tool.Refused, "not on main"):
            self.deploy_kind("unmerged")
        directory = Path(tempfile.mkdtemp(prefix="release-", dir=self.root))
        with tarfile.open(archive) as opened:
            opened.extractall(directory, filter="data")
        with self.assertRaisesRegex(tool.Refused, "not on main"):
            self.host.install(str(directory), build)
        # Without its mark the release has another build ID.
        manifest = json.loads((directory / "release.json").read_text())
        del manifest["unmerged"]
        with self.assertRaisesRegex(tool.Refused, "does not match"):
            tool.read_manifest(json.dumps(manifest).encode(), build)
        self.assertEqual(self.slots(), [])
        self.assertEqual([command for command in self.commands if command[0] == "systemctl"], [])

    def test_changed_units_need_root(self):
        self.install()
        installed = self.root / "etc/systemd/system/justup-preview-api.service"
        installed.write_text(installed.read_text() + "# changed\n")
        with self.assertRaisesRegex(tool.Refused, "root must run justup-deploy install first"):
            self.deploy()
        self.assertIsNone(self.host.link("current"))

    def test_one_dead_unit_or_a_broken_answer_is_unhealthy(self):
        self.install()
        self.deploy(0)
        for unit in tool.SERVICES:
            self.dead_units = {unit}
            with self.subTest(unit), self.assertRaisesRegex(tool.Refused, "needs an operator"):
                self.deploy(1)
        self.dead_units = set()
        self.version_error = http.client.BadStatusLine("x")
        with self.assertRaisesRegex(tool.Refused, "needs an operator"):
            self.deploy(1)
        self.version_error = None
        self.assertEqual(self.host.status()["current"]["buildId"], RELEASES[0][1])
        self.deploy(1)

    def test_a_crash_at_any_step_keeps_the_last_good_release(self):
        class Crash(BaseException):
            pass

        for action in ("deploy", "rollback"):
            unproven = False
            for step in range(1, 40):
                with self.subTest(action=action, step=step):
                    self.setUp()
                    self.install()
                    self.deploy(0)
                    if action == "rollback":
                        self.deploy(1)
                    good = self.host.status()["current"]["buildId"]
                    remaining = [step]

                    def dying(call):
                        def attempt(*args):
                            # From the crash on, nothing this process does takes effect.
                            remaining[0] -= 1
                            if remaining[0] <= 0:
                                raise Crash
                            return call(*args)
                        return attempt

                    for name in ("set_link", "set_activating", "systemctl"):
                        setattr(self.host, name, dying(getattr(self.host, name)))
                    # The report after a finished activation is not one of its steps.
                    self.host.status = lambda: None
                    crashed = False
                    try:
                        self.deploy(1) if action == "deploy" else self.host.rollback()
                    except Crash:
                        crashed = True
                    if not crashed:
                        break
                    self.host = self.make_host()
                    # The operator sees that the running release is unproven, and nothing in between good and unproven.
                    status = self.host.status()
                    if not status["activating"]:
                        self.assertEqual(status["current"]["buildId"], good)
                    unproven = unproven or status["activating"]
                    known = self.host.link("previous") if self.host.activating() else self.host.link("current")
                    self.assertEqual(json.loads((known / "release.json").read_text())["buildId"], good)
                    # A next release that fails, with no room to spare, still returns to the good one.
                    self.broken = {RELEASES[1 - [build for _, build in RELEASES].index(good)][1]}
                    with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
                        self.deploy(1 - [build for _, build in RELEASES].index(good))
                    self.assertEqual(self.host.status()["current"]["buildId"], good)
                    self.assertFalse(self.host.status()["activating"])
            self.assertTrue(unproven)
            self.assertFalse(crashed)
            self.assertGreater(step, 10)

    def test_a_signal_during_activation_returns_to_the_release_before(self):
        self.install()
        self.deploy(0)
        answers = [tool.Interrupted(15), None]
        answer = self.host.version

        def interrupted(slot):
            error = answers.pop(0)
            if error:
                raise error
            return answer(slot)

        self.host.version = interrupted
        with self.assertRaises(tool.Interrupted):
            self.deploy(1)
        self.host.version = answer
        self.assertEqual(self.host.status()["current"]["buildId"], RELEASES[0][1])
        self.assertFalse(self.host.activating())

    def test_an_extended_header_is_refused_without_reading_it(self):
        self.install()
        size = 64 * 1024**2

        def extended(kind):
            header = tarfile.TarInfo("PaxHeaders/x")
            header.type, header.size = kind, size
            return header.tobuf(tarfile.USTAR_FORMAT)

        class Zeros:
            """The header, then as many zero bytes as anybody asks for."""
            def __init__(self, start):
                self.start = start

            def read(self, wanted):
                data, self.start = self.start[:wanted], self.start[wanted:]
                return data or bytes(wanted)

        for kind in (tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.SYMTYPE):
            inner = request(gzip.compress(extended(kind) + bytes(1024)))
            for name, stream in (("request", Zeros(extended(kind))), ("release", inner)):
                with self.subTest(name, kind=kind):
                    tracemalloc.start()
                    try:
                        with self.assertRaisesRegex(tool.Refused, "extended header"):
                            tool.handle(self.host, [], f"deploy {RELEASES[0][1]}", stream)
                        self.assertLess(tracemalloc.get_traced_memory()[1], 8 * 1024**2)
                    finally:
                        tracemalloc.stop()
        self.assertEqual(self.slots(), [])

    def test_large_content_and_exhausted_memory_are_refused(self):
        self.install()
        with self.assertRaisesRegex(tool.Refused, "Too large: config/api.env"):
            self.deploy(config={**CONFIG, "api.env": bytes(tool.CONFIG_LIMIT + 1)})

        def exhausted(*args):
            raise MemoryError

        self.host.extract = exhausted
        with self.assertRaisesRegex(tool.Refused, "MemoryError"):
            self.deploy()
        self.assertEqual(self.slots(), [])

    def test_a_trickling_answer_ends_at_the_deadline(self):
        class Trickle(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                try:
                    for _ in range(100):
                        self.wfile.write(b" ")
                        time.sleep(0.05)
                except OSError:
                    pass

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Trickle)
        server.daemon_threads = True
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        slot = self.root / "slot"
        (slot / "config").mkdir(parents=True)
        (slot / "config/api.env").write_text("JUSTUP_TRUSTED_INGRESS_SECRET=synthetic\n")
        host = tool.Host(root=self.root, api=f"http://127.0.0.1:{server.server_port}", request_seconds=0.3)
        started = time.monotonic()
        with self.assertRaises(TimeoutError):
            host.request_version(slot)
        self.assertLess(time.monotonic() - started, 3)

    def test_an_earlier_failure_does_not_hold_back_a_start(self):
        self.install()
        self.deploy(0)
        verbs = [command[1:] for command in self.commands if command[0] == "systemctl"]
        for unit in tool.SERVICES:
            self.assertLess(verbs.index(("reset-failed", unit)), verbs.index(("restart", *tool.SERVICES)))

    def test_only_the_pinned_claude_program_is_installed(self):
        program, content = self.root / "download", b"synthetic claude program"
        program.write_bytes(content)
        pin = {"version": "9.9.9", "sha256": hashlib.sha256(content).hexdigest(), "bytes": len(content)}
        installed = self.root / "srv/justup_preview/claude/claude"
        with mock.patch.object(tool, "CLAUDE", pin):
            with self.assertRaisesRegex(tool.Refused, "install first"):
                tool.handle(self.host, ["install-claude", str(program)], "", None)
            self.install()
            tool.handle(self.host, ["install-claude", str(program)], "", None)
            self.assertEqual(installed.read_bytes(), content)
            self.assertEqual(installed.stat().st_mode & 0o7777, 0o755)
            for other in (content[::-1], content + b"x"):
                program.write_bytes(other)
                with self.assertRaisesRegex(tool.Refused, "Not Claude Code 9.9.9"):
                    tool.handle(self.host, ["install-claude", str(program)], "", None)
            program.write_bytes(content)
            self.free = 1024
            with self.assertRaisesRegex(tool.Refused, "lacks room"):
                tool.handle(self.host, ["install-claude", str(program)], "", None)
        self.assertEqual(installed.read_bytes(), content)
        self.assertEqual([path.name for path in installed.parent.iterdir()], ["claude"])
        self.assertRegex(tool.CLAUDE["sha256"], "^[0-9a-f]{64}$")
        with self.assertRaises(tool.Refused):
            tool.handle(self.host, [], f"install-claude {program}", None)

    def test_a_stalled_upload_ends(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.addCleanup(os.close, writer)
        with self.assertRaisesRegex(tool.Refused, "stalled"):
            tool.Upload(reader, idle=0.01).read(1)
        os.write(writer, b"x")
        with self.assertRaisesRegex(tool.Refused, "stalled"):
            tool.Upload(reader, total=0).read(1)
        self.assertEqual(tool.Upload(reader).read(8), b"x")

    def test_log_retention_is_installed_and_checked(self):
        self.install()
        conf = self.root / "etc/systemd/journald@justup.conf"
        self.assertEqual(conf.read_bytes(), (HERE / "justup.journald.conf").read_bytes())
        self.deploy(0)
        self.old_logs = "an old entry\n"
        with self.assertRaisesRegex(tool.Refused, "older than seven days"):
            self.deploy(1)
        self.old_logs = ""
        conf.write_text("[Journal]\nMaxRetentionSec=1month\n")
        with self.assertRaisesRegex(tool.Refused, "journald@justup.conf differs"):
            self.deploy(1)
        conf.with_name("journald@justup.conf.d").mkdir()
        with self.assertRaisesRegex(tool.Refused, "overrides the log retention"):
            self.deploy(1)
        self.assertEqual(self.host.status()["current"]["buildId"], RELEASES[0][1])

    def test_foreign_services_and_paths_are_refused(self):
        for unit in ("systemd-journald.service", "jobseek-lightpanda-network.service", "murmur.service", "cloudflared.service", "docker.service", "justup-other.service"):
            with self.subTest(unit), self.assertRaisesRegex(tool.Refused, "Not a Justup unit"):
                self.host.systemctl("stop", unit)
        for path in ("/mnt/murmur/data", "/var/lib/docker", "/etc/systemd/system/docker.service", "/srv/justup_preview/../jobseek", "/srv/justup_preview_other"):
            with self.subTest(path), self.assertRaisesRegex(tool.Refused, "Not a Justup path"):
                self.host.path(path)
        self.assertEqual(self.commands, [])

    def test_units_that_touch_another_service_are_refused(self):
        api = (HERE / "justup-preview-api.service").read_text()
        for change in ("Conflicts=jobseek-lightpanda-network.service", "PartOf=docker.service", "ExecStartPre=/usr/bin/docker ps", "ExecStop=/bin/true"):
            with self.subTest(change), self.assertRaises(tool.Refused):
                tool.check_unit("justup-preview-api.service", api.replace("[Service]", f"[Service]\n{change}"))
        with self.assertRaisesRegex(tool.Refused, "own Justup user"):
            tool.check_unit("justup-preview-api.service", api.replace("User=justup-preview-api", "User=root"))
        with self.assertRaisesRegex(tool.Refused, "Not a Justup unit"):
            tool.check_unit("cloudflared.service", api)

    def test_a_remote_request_cannot_install_or_pass_other_commands(self):
        for words in ("", "install /tmp/x " + "a" * 64, "status; id", "deploy", "rollback now", "deploy ABC", "open", "open ABC"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                tool.handle(self.host, [], words, None)


if __name__ == "__main__":
    unittest.main()
