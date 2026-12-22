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
RELEASES = [(Path(archive), build) for archive, build in json.loads(os.environ["JUSTUP_TEST_RELEASES"])]
loader = importlib.machinery.SourceFileLoader("justup_deploy", str(HERE / "justup-deploy"))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_loader("justup_deploy", loader)
tool = importlib.util.module_from_spec(spec)
loader.exec_module(tool)

CONFIG = {"api.env": b"JUSTUP_TRUSTED_INGRESS_SECRET=synthetic\n", "runner.env": b"# none\n", "runner.json": b"{}", "tunnel.env": b"TUNNEL_TOKEN=synthetic\n",
          "alert.env": b"JUSTUP_ALERT_EMAIL=operator@example.org\n", "backup.env": b"# none\n", "ingest.env": b"# defaults\n"}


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
        self.ingest_log, self.answer, self.lose_database, self.streams = "", {"event": "restore", "status": "succeeded"}, False, []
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

    def run_command(self, *command, stdin="", seconds=180):
        self.commands.append(command)
        if command[0] == "journalctl":
            return self.old_logs if "--until=-7days" in command else self.ingest_log
        if command[0] == "systemd-run":
            self.streams.append(stdin)
            if self.lose_database:
                self.database.unlink()
            if isinstance(self.answer, BaseException):
                raise self.answer
            return json.dumps(self.answer)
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
            "lacks configuration: tunnel.env": lambda: self.deploy(config={name: value for name, value in CONFIG.items() if name != "tunnel.env"}),
            "not a setting": lambda: self.deploy(config={**CONFIG, "api.env": f"JUSTUP_BUILD_ID={build}\n".encode()}),
            "Unexpected entry in the request: ../escape": lambda: self.deploy(extra=[("../escape", b"")]),
            "Unexpected entry in the request: config/other": lambda: self.deploy(extra=[("config/other", b"")]),
            "could not be stored|lacks files|ends early": lambda: tool.handle(self.host, [], f"deploy {build}", request(archive.read_bytes()[:-2000])),
        }
        for message, act in cases.items():
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message):
                act()
        self.assertEqual(self.slots(), [])
        self.assertEqual(self.commands, [])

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

    def with_backup(self):
        """A running release with a database and one backup."""
        self.install()
        self.deploy()
        self.database = self.root / "srv/justup_preview/state/preview.sqlite"
        self.database.touch()
        (self.root / "srv/justup_preview/backups/20260101T002000Z").mkdir()
        self.commands.clear()

    def ask(self, words, stream=None):
        return tool.handle(self.host, [], words, stream)

    def outcomes(self):
        return [(entry["request"], entry["outcome"]) for entry in map(json.loads, self.ask("logs audit")["lines"])]

    def test_a_restore_runs_confined_while_everything_that_writes_is_stopped(self):
        self.with_backup()
        self.assertEqual(self.ask("status")["backups"], ["20260101T002000Z"])
        self.commands.clear()
        self.assertEqual(self.ask("restore 20260101T002000Z 20260101T002000Z"), self.answer)
        verbs = [command[:2] if command[0] == "systemctl" else command[:1] for command in self.commands]
        self.assertEqual(verbs[:4], [("systemctl", "stop"), ("systemd-run",), ("systemctl", "start"), ("systemctl", "start")])
        self.assertEqual(set(self.commands[0][2:]), {*tool.SERVICES, *tool.INGEST, tool.ACCEPT_DROP, *tool.BACKUP})
        self.assertEqual(self.commands[2][2:], tool.SERVICES)
        run = self.commands[1]
        self.assertEqual(run[-4:], ("/srv/justup_preview/current/runtime/bin/node", "deploy/host/operator.mjs", "restore", "20260101T002000Z"))
        for value in ("User=justup-preview-api", "PrivateNetwork=yes", "ProtectSystem=strict", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "Slice=justup-preview.slice"):
            self.assertIn(f"--property={value}", run)
        self.assertEqual(self.outcomes()[-2:], [("restore 20260101T002000Z 20260101T002000Z", "started"), ("restore 20260101T002000Z 20260101T002000Z", "done")])
        self.assertEqual((self.root / "srv/justup_preview/audit.log").stat().st_mode & 0o777, 0o600)

    def test_only_an_uploaded_backup_reads_standard_input(self):
        self.with_backup()
        self.ask("restore upload upload", mock.Mock(descriptor=7))
        self.ask("restore 20260101T002000Z 20260101T002000Z", mock.Mock(descriptor=7))
        self.assertEqual(self.streams, [7, ""])

    def test_a_failed_restore_starts_the_old_database_again(self):
        self.with_backup()
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"event":"operator","status":"failed","error":"journal_missing"}\n')
        with self.assertRaisesRegex(tool.Refused, "journal_missing"):
            self.ask("restore 20260101T002000Z 20260101T002000Z")
        self.assertEqual([command[2:] for command in self.commands if command[:2] == ("systemctl", "start")], [tool.SERVICES, (tool.INGEST[0], tool.BACKUP[0])])
        self.assertEqual(self.outcomes()[-1][1], "refused: restore failed: journal_missing")

    def test_an_interrupted_restore_stops_its_unit_before_starting_again(self):
        self.with_backup()
        self.answer = tool.Interrupted(15)
        with self.assertRaises(tool.Interrupted):
            self.ask("restore 20260101T002000Z 20260101T002000Z")
        after = self.commands[[command[0] for command in self.commands].index("systemd-run") + 1:]
        self.assertEqual(after[0], ("systemctl", "stop", tool.OPERATOR))
        self.assertEqual(after[1][:2], ("systemctl", "start"))

    def test_nothing_starts_without_a_database(self):
        self.with_backup()
        self.lose_database = True
        with self.assertRaisesRegex(tool.Refused, "needs an operator"):
            self.ask("restore 20260101T002000Z 20260101T002000Z")
        self.assertFalse([command for command in self.commands if command[:2] == ("systemctl", "start")])

    def test_a_restore_needs_the_same_existing_backup_twice(self):
        self.with_backup()
        for words, message in {"restore 20260101T002000Z 20260102T002000Z": "names differ", "restore 20260102T002000Z 20260102T002000Z": "no such backup",
                               "restore 20260101T002000Z": "Send one of", "restore replaced replaced": "Send one of"}.items():
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, message):
                self.ask(words)
        self.assertEqual(self.commands, [])

    def test_a_drop_is_accepted_only_after_a_run_refused_for_it(self):
        self.with_backup()
        self.ingest_log = 'plain\n{"event":"ingest","status":"failed","error":"timeout"}\n'
        with self.assertRaisesRegex(tool.Refused, "was not refused"):
            self.ask("accept-drop justup-ingest justup-ingest")
        self.ingest_log = '{"event":"ingest","status":"failed","error":"sweep_incomplete","found":700,"refused":{"stored":1000,"received":700}}\n'
        self.assertEqual(self.ask("accept-drop justup-ingest justup-ingest")["refused"], {"stored": 1000, "received": 700})
        self.assertEqual(self.commands[-1], ("systemctl", "start", "--no-block", tool.ACCEPT_DROP))
        self.assertTrue({f"--unit={tool.INGEST[1]}", f"--unit={tool.ACCEPT_DROP}"} <= set(self.commands[-2]))
        self.ingest_log += '{"event":"ingest","status":"succeeded","found":990}\n'
        with self.assertRaisesRegex(tool.Refused, "was not refused"):
            self.ask("accept-drop justup-ingest justup-ingest")

    def test_a_halt_is_cleared_by_provider_and_reason(self):
        self.with_backup()
        self.answer = {"event": "clear_halt", "cleared": True}
        self.assertEqual(self.ask("clear-halt anthropic provider_auth"), self.answer)
        self.assertEqual(self.commands[-1][-3:], ("clear-halt", "anthropic", "provider_auth"))

    def test_logs_name_a_justup_service_and_leave_no_audit_line(self):
        self.with_backup()
        before = self.outcomes()
        self.ingest_log = "one\ntwo\n"
        self.assertEqual(self.ask("logs ingest 50"), {"lines": ["one", "two"]})
        self.assertEqual(self.commands[-1], ("journalctl", "--namespace=justup", "--unit=justup-ingest.service", f"--unit={tool.ACCEPT_DROP}", "--lines=50",
                                             "--output=short-iso", "--no-pager", "--quiet"))
        for words in ("logs docker", "logs api 5000", "logs api -f", "logs"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                self.ask(words)
        self.assertEqual(self.outcomes(), before)

    def test_a_remote_request_cannot_install_or_pass_other_commands(self):
        for words in ("", "install /tmp/x " + "a" * 64, "status; id", "deploy", "rollback now", "deploy ABC", "status\n", "logs api\n", "rollback\n",
                      "clear-halt anthropic provider_auth --help", "clear-halt --db provider_auth", "restore ../state ../state", "accept-drop api api"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                tool.handle(self.host, [], words, None)


if __name__ == "__main__":
    unittest.main()
