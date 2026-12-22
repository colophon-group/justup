"""Deployments against a temporary root with a recording service manager. Run by host.test.mjs, which builds the releases."""
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
RELEASES = [(Path(archive), build) for archive, build in json.loads(os.environ["JUSTUP_TEST_RELEASES"])]
loader = importlib.machinery.SourceFileLoader("justup_deploy", str(HERE / "justup-deploy"))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_loader("justup_deploy", loader)
tool = importlib.util.module_from_spec(spec)
loader.exec_module(tool)

CONFIG = {"api.env": b"JUSTUP_TRUSTED_INGRESS_SECRET=synthetic\n", "runner.env": b"# none\n", "runner.json": b"{}", "tunnel.env": b"TUNNEL_TOKEN=synthetic\n"}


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

    def run_command(self, *command):
        self.commands.append(command)
        return "active\n"

    def version(self, slot):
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
        self.assertEqual((volume / "state/private-generation").stat().st_mode & 0o7777, 0o640)
        self.assertEqual([command[2:] for command in self.commands if command[:2] == ("systemctl", "start")], [(tool.MOUNT,)])
        generation = (volume / "state/private-generation").read_text()
        self.install()
        self.assertEqual((volume / "state/private-generation").read_text(), generation)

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
            self.assertLessEqual(set(command[2:]), tool.UNITS)
        self.assertEqual({command[0] for command in self.commands}, {"systemctl", "visudo", "systemd-sysusers"})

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
            "could not be stored|lacks files": lambda: tool.handle(self.host, [], f"deploy {build}", request(archive.read_bytes()[:-2000])),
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

    def test_foreign_services_and_paths_are_refused(self):
        for unit in ("jobseek-lightpanda-network.service", "murmur.service", "cloudflared.service", "docker.service", "justup-other.service"):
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
        for words in ("", "install /tmp/x " + "a" * 64, "status; id", "deploy", "rollback now", "deploy ABC"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                tool.handle(self.host, [], words, None)


if __name__ == "__main__":
    unittest.main()
