"""Deployments against a temporary root with a recording service manager. Run by host.test.mjs or directly with unittest."""
import atexit
from concurrent.futures import ThreadPoolExecutor
import contextlib
import datetime
import fnmatch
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
import re
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import tracemalloc
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.parse

HERE = Path(__file__).resolve().parent


def _bootstrap_fixtures():
    """Build synthetic releases when run standalone via `python3 -m unittest` instead of host.test.mjs."""
    directory = Path(tempfile.mkdtemp(prefix="justup-host-standalone-"))
    atexit.register(shutil.rmtree, directory, True)
    script = """
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describeRelease, packRelease } from './deploy/release/release.mjs';
import { describeNotices } from './server/policy-proof.mjs';
import { exampleSettings, render } from './deploy/host/config.mjs';
import { shippedSettings } from './deploy/host/settings.mjs';
process.umask(0o022);
const directory = process.argv[1], here = join(process.cwd(), 'deploy/host'), ingest = join(process.cwd(), 'deploy/ingest');
const isUnit = name => /\\.(?:service|timer|slice|mount)$/u.test(name);
const units = new Map();
for (const dir of [here, ingest]) for (const name of await readdir(dir)) if (isUnit(name)) units.set(name, await readFile(join(dir, name), 'utf8'));
const releases = {};
let config;
const kinds = { first: 'a', second: 'b', changed: 'c', missing: 'd', stale: 'e', foreign: 'f', unmerged: '1', raised: '2', withoutPlus: '9' };
for (const [kind, sha] of Object.entries(kinds)) {
  const root = join(directory, sha), page = text => path => `${path} ${text}<meta name="justup-policy-version" content="1"><meta name="justup-policy-plus" content="${kind !== 'withoutPlus'}"><meta name="justup-policy-reviewed" content="true">`;
  const served = page(kind === 'changed' ? 'new text' : 'text');
  await mkdir(join(root, 'web/assets'), { recursive: true });
  await describeNotices(async path => { await writeFile(join(root, 'web/assets', path), served(path)); return served(path); });
  const proof = { sourceCommit: (kind === 'stale' ? 'a' : sha).repeat(40), assetsSha256: '0'.repeat(64), ...await describeNotices(kind === 'foreign' ? page('of another build') : served) };
  await writeFile(join(root, 'settings.json'), JSON.stringify(shippedSettings()));
  config ??= Object.fromEntries(render(exampleSettings('https://site.example.test', proof)));
  if (kind !== 'missing') await writeFile(join(root, 'policy-proof.json'), JSON.stringify(proof));
  await mkdir(join(root, 'units'), { recursive: true }); await mkdir(join(root, 'host')); await mkdir(join(root, 'app/server'), { recursive: true });
  for (const [name, text] of units) await writeFile(join(root, 'units', name), text);
  for (const name of await readdir(here)) if (name.startsWith('justup') && !isUnit(name)) await writeFile(join(root, 'host', name), await readFile(join(here, name)));
  await writeFile(join(root, 'app/server/main.mjs'), `// release ${sha}\\n`);
  await mkdir(join(root, 'runtime/bin'), { recursive: true });
  await writeFile(join(root, 'runtime/bin/node'), 'x'.repeat(70_000)); await chmod(join(root, 'runtime/bin/node'), 0o755);
  const release = await describeRelease(root, { sourceSha: sha.repeat(40), treeSha: sha.repeat(40), runtimes: { node: '1.0.0' }, schemaVersion: kind === 'raised' ? 43 : 42, unmerged: kind === 'unmerged' });
  const archive = join(directory, `${sha}.tar.gz`);
  await packRelease(root, archive);
  releases[kind] = [archive, release.buildId, proof.noticesSha256];
}
const lost = new DatabaseSync(join(directory, 'lost.sqlite'));
lost.exec("PRAGMA cache_size=1; CREATE TABLE t(x); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO t SELECT hex(randomblob(200)) FROM n; BEGIN; UPDATE t SET x='new'||x;");
await copyFile(join(directory, 'lost.sqlite-journal'), join(directory, 'cut-off-journal')); lost.close();
console.log(JSON.stringify({ releases, config, journal: join(directory, 'cut-off-journal') }));
"""
    output = subprocess.run(["node", "--input-type=module", "-e", script, str(directory)], cwd=HERE.parent.parent, check=True, capture_output=True, text=True).stdout
    data = json.loads(output)
    os.environ["JUSTUP_TEST_RELEASES"] = json.dumps(data["releases"])
    os.environ["JUSTUP_TEST_CONFIG"] = json.dumps(data["config"])
    os.environ["JUSTUP_TEST_JOURNAL"] = data["journal"]


if "JUSTUP_TEST_RELEASES" not in os.environ:
    _bootstrap_fixtures()

BUILDS = {kind: (Path(archive), build, notices) for kind, (archive, build, notices) in json.loads(os.environ["JUSTUP_TEST_RELEASES"]).items()}
RELEASES = [BUILDS[kind][:2] for kind in ("first", "second")]
loader = importlib.machinery.SourceFileLoader("justup_deploy", str(HERE / "justup-deploy"))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_loader("justup_deploy", loader)
tool = importlib.util.module_from_spec(spec)
loader.exec_module(tool)

SET = "20260101T002000Z"
ORIGIN = "https://site.example.test"
# Every switch on, as config.mjs writes it, with the notices of the first release approved.
CONFIG = {name: content.encode() for name, content in json.loads(os.environ["JUSTUP_TEST_CONFIG"]).items()}


def replaced(file, old, new):
    content = CONFIG[file].decode()
    assert old in content, old
    return {**CONFIG, file: content.replace(old, new).encode()}


def approving(kind):
    return replaced("api.env", BUILDS["first"][2], BUILDS[kind][2])

SWITCH = "JUSTUP_STRIPE_MODE"
NOT_SELLING = {**approving("withoutPlus"),
               "api.env": approving("withoutPlus")["api.env"].replace(f"{SWITCH}=live".encode(), f"{SWITCH}=off".encode()),
               "runner.json": json.dumps({key: value for key, value in json.loads(CONFIG["runner.json"]).items() if key != "stripeBilling"}).encode()}


def archive_commit(archive_bytes):
    try:
        with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as opened:
            return json.loads(opened.extractfile("release.json").read())["sourceSha"]
    except Exception:
        return "a" * 40


def ssh_sign(statement_bytes: bytes, key_path: Path, namespace: str = tool.RELEASE_NAMESPACE) -> bytes:
    with tempfile.TemporaryDirectory(prefix="justup-sign-") as temp_dir:
        stmt = Path(temp_dir) / "statement.json"
        stmt.write_bytes(statement_bytes)
        subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key_path), "-n", namespace, str(stmt)], check=True, capture_output=True)
        return Path(f"{stmt}.sig").read_bytes()


def build_statement(archive_bytes, build_id, config=None, *, commit=None, origin="main", reason=None, signed_at="2026-01-01T00:00:00Z", oldest_allowed=None, config_digests=None):
    cfg = CONFIG if config is None else config
    digests = config_digests if config_digests is not None else {name: hashlib.sha256(content).hexdigest() for name, content in sorted(cfg.items())}
    statement = {
        "buildId": build_id,
        "commit": commit or archive_commit(archive_bytes),
        "archiveSha256": hashlib.sha256(archive_bytes).hexdigest(),
        "configSha256": digests,
        "origin": origin,
        "signedAt": signed_at,
        "oldestAllowed": oldest_allowed,
    }
    if reason is not None:
        statement["reason"] = reason
    return (json.dumps(statement, indent=2) + "\n").encode("utf-8")


def request(archive, config=None, extra=(), *, statement=None, signature=None, statement_first=True):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w") as outer:
        header_entries = []
        if statement is not None:
            header_entries.append((tool.STATEMENT_FILE, statement))
        if signature is not None:
            header_entries.append((tool.SIGNATURE_FILE, signature))
        config_entries = [(f"config/{name}", content) for name, content in (CONFIG if config is None else config).items()]
        ordered = [*header_entries, *config_entries, *extra, ("justup-release.tar.gz", archive)] if statement_first else [*config_entries, *header_entries, *extra, ("justup-release.tar.gz", archive)]
        for name, content in ordered:
            member = tarfile.TarInfo(name)
            member.size = len(content)
            outer.addfile(member, io.BytesIO(content))
    output.seek(0)
    return output


def packed(pages=1, content=4096):
    """A packed file that starts as a database of so many pages of 4096 bytes does."""
    head = b"SQLite format 3\0" + (4096).to_bytes(2, "big") + bytes(10) + pages.to_bytes(4, "big")
    return gzip.compress(head + bytes(content - len(head)))


def database(text="", schema=42, mark=tool.LIVE_MARK):
    """The start of a database file, with a text in place of its content."""
    return b"SQLite format 3\0" + bytes(2) + b"\2\2" + bytes(40) + schema.to_bytes(4, "big") + bytes(4) + mark.to_bytes(4, "big") + bytes(28) + text.encode()


def text_of(path):
    return path.read_bytes().removeprefix(database()).decode()


class DeployTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key_dir = Path(tempfile.mkdtemp(prefix="justup-keys-"))
        cls.keys = {}
        cls.pubs = {}
        for name in ("owner", "spare", "rogue"):
            path = cls.key_dir / f"{name}_ed25519"
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(path)], check=True)
            cls.keys[name] = path
            cls.pubs[name] = Path(f"{path}.pub").read_text().strip()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.key_dir, ignore_errors=True)

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="justup-host-"))
        self.addCleanup(shutil.rmtree, self.root)
        self.commands, self.broken, self.free, self.ticks = [], set(), 20 * 1000**3, 0
        self.old_logs, self.dead_units, self.version_error, self.mounted, self.accepted = "", set(), None, False, None
        # The state of each loaded unit, for a test that asks for more than whether one is dead.
        self.unit_states = None
        self.ingest_log, self.answer, self.billing, self.ready = "", {"event": "restore", "status": "succeeded"}, {"restoredBilling": "checked"}, ("preview.sqlite",)
        # As on a server: a public address of each kind beside addresses that every unit denies already.
        self.addresses = {"lo": ["127.0.0.1", "::1"], "eth0": ["203.0.113.7", "2001:db8::7", "fe80::1"], "docker0": ["172.17.0.1"], "empty": []}
        self.probe = lambda command, targets: {name: "EPERM" for name in targets}
        self.prepared, self.creates = database("prepared"), True
        self.mails, self.mail_failure, self.on_mail = [], None, lambda command: None
        self.members = {}
        self.device, self.loops, self.cut_off_at = "/dev/loop3", "/dev/loop3\n", None
        self.compared, self.stripe, self.customers, self.violations = True, "none", "none", []
        # What the running API lets people do, set when it starts; None while it is stopped.
        self.api_open = None
        # The runner acts at Stripe by itself, and must never do so on a restored database that was not compared.
        self.addCleanup(lambda violations: self.assertEqual(violations, []), self.violations)
        (self.root / "etc/systemd/system").mkdir(parents=True)
        (self.root / "etc/justup").mkdir(parents=True)
        self.write_signers(("owner", "owner@justup"), ("spare", "spare@justup"))
        (self.root / "var/lib").mkdir(parents=True)
        self.host = self.make_host()

    def write_signers(self, *entries):
        lines = [f"{principal} {self.pubs[key_name]}\n" for key_name, principal in entries]
        (self.root / "etc/justup/release-signers").write_text("".join(lines))

    def signed(self, archive_bytes, build_id, config=None, *, key="owner", namespace=tool.RELEASE_NAMESPACE, signed_at=None, **options):
        timestamp = signed_at or f"{self.clock():%Y-%m-%dT%H:%M:%SZ}"
        statement = build_statement(archive_bytes, build_id, config=config, signed_at=timestamp, **options)
        signature = ssh_sign(statement, self.keys[key], namespace=namespace)
        return statement, signature

    def signed_request(self, archive_bytes, build_id, config=None, extra=(), *, key="owner", namespace=tool.RELEASE_NAMESPACE, signed_at=None, statement_first=True, **statement_options):
        statement, signature = self.signed(archive_bytes, build_id, config=config, key=key, namespace=namespace, signed_at=signed_at, **statement_options)
        return request(archive_bytes, config=config, extra=extra, statement=statement, signature=signature, statement_first=statement_first)

    def make_host(self, **options):
        host = tool.Host(root=self.root, run=self.run_command, version=self.version, health=lambda slot: {"ingest": {"lastSuccess": self.accepted}}, free=lambda path: self.free,
                         chown=lambda *args: None, mounted=lambda path: self.mounted or (self.root / "var/lib/justup-preview.disk").exists(), clock=self.clock, health_seconds=0, **options)
        host.group = lambda name: os.getgid()
        host.account = lambda name: (os.getuid(), os.getgid())
        host.members = lambda group: self.members.get(group, set())
        return host

    def clock(self):
        self.ticks += 1
        return datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=self.ticks)

    def run_command(self, *command, stdin="", seconds=180):
        self.commands.append(command)
        self.stdin = stdin
        if command[0] == "ip":
            return json.dumps([{"ifname": name, "addr_info": [{"local": address} for address in addresses]} for name, addresses in self.addresses.items()])
        if any(word.endswith("network-probe.mjs") for word in command):
            return json.dumps(self.probe(command, json.loads(command[-1])))
        if "deploy/host/alert.mjs" in command:
            self.on_mail(command)
            if self.mail_failure:
                raise self.mail_failure
            self.mails.append(stdin)
            return ""
        if "--create-database" in command:
            if isinstance(self.answer, BaseException):
                raise self.answer
            (self.volume / "state/preview.sqlite").write_bytes(self.prepared)
            (self.volume / "journal/deletion-journal.jsonl").write_text("new")
            return '{"database":"created"}\n'
        if command[0] == "systemd-run":
            answer = self.billing if "server/restored-billing.mjs" in command else self.answer
            if isinstance(answer, BaseException):
                raise answer
            if "server/restored-billing.mjs" in command:
                self.compared = True
            if "stripe-customers" in command:
                return json.dumps({"stripe": self.customers})
            if "find-stripe" in command:
                return json.dumps({"stripe": self.stripe})
            if "restore" in command:
                self.compared = False
                work = self.volume / "restore/work"
                self.seen = sorted(str(path.relative_to(work)) for path in work.rglob("*") if path.is_file())
                (work / "ready").mkdir()
                for name in self.ready:
                    (work / "ready" / name).write_bytes(self.prepared if name == "preview.sqlite" else b"prepared")
            return json.dumps(answer)
        if command[0] == "fallocate":
            os.truncate(command[3], self.cut_off_at or int(command[2]))
            if self.cut_off_at:
                raise subprocess.CalledProcessError(1, command)
            return ""
        if command[0] == "losetup" and "--output=NAME" in command:
            return self.loops
        if command[0] == "findmnt":
            return f"{self.device}\n"
        if command[0] == "openssl":
            return subprocess.run(command, check=True, capture_output=True, text=True).stdout
        if command[0] == "ssh-keygen":
            if isinstance(stdin, bytes):
                return subprocess.run(command, check=True, capture_output=True, input=stdin).stdout.decode("utf-8", "replace")
            return subprocess.run(command, check=True, capture_output=True, text=True, encoding="utf-8", input=stdin).stdout
        if command[0] == "journalctl":
            return self.old_logs if "--until=-7days" in command else self.ingest_log
        if command[1] in ("start", "restart", "enable") and tool.SERVICES[1] in command and self.uncompared():
            self.violations.append(command)
        if tool.SERVICES[0] in command[2:]:
            if command[1] == "stop":
                self.api_open = None
            elif command[1] == "restart":
                self.api_open = self.api_opened_by()
        if command[1] == "is-active" and self.unit_states is not None:
            states = [state for unit, state in self.unit_states.items() if any(fnmatch.fnmatchcase(unit, word) for word in command[2:])]
            if "active" not in states:
                raise subprocess.CalledProcessError(3 if states else 4, command, output="".join(f"{state}\n" for state in states))
            return "".join(f"{state}\n" for state in states)
        # Like the real one: several units are active when any one of them is.
        if command[1] == "is-active" and self.dead_units.issuperset(command[2:]):
            raise subprocess.CalledProcessError(3, command, output="inactive\n")
        return "active\n"

    def uncompared(self):
        path = self.volume / "state/preview.sqlite"
        return not self.compared and path.exists() and text_of(path) == "prepared"

    def version(self, slot):
        if self.version_error:
            raise self.version_error
        # The API refuses a restored database that was not compared with Stripe.
        if self.uncompared():
            raise ConnectionRefusedError
        release = json.loads((slot / "release.json").read_text())
        running = json.loads((self.host.link("current") / "release.json").read_text())
        self.assertEqual(release["buildId"], running["buildId"])
        return {"sourceCommit": release["sourceSha"], "buildIdentity": release["buildId"], "open": self.api_open, "runner": {"ready": release["buildId"] not in self.broken}}

    def install(self, index=0, *size, **sign_options):
        archive, build = RELEASES[index]
        directory = Path(tempfile.mkdtemp(prefix="release-", dir=self.root))
        with tarfile.open(archive) as opened:
            opened.extractall(directory, filter="data")
        statement, signature = self.signed(archive.read_bytes(), build, **sign_options)
        stmt_path = Path(tempfile.mkdtemp(prefix="statement-", dir=self.root)) / tool.STATEMENT_FILE
        stmt_path.write_bytes(statement)
        Path(f"{stmt_path}.sig").write_bytes(signature)
        result = tool.handle(self.host, ["install", str(directory), build, str(stmt_path), *size], "", None)
        self.extracted = (str(directory), build)
        path = self.volume / "state/preview.sqlite"
        if self.creates and not path.exists():
            path.write_bytes(database())
        return result

    def deploy(self, index=0, **options):
        archive, build = RELEASES[index]
        return tool.handle(self.host, [], f"deploy {build}", self.signed_request(archive.read_bytes(), build, **options))

    def back(self):
        return tool.handle(self.host, [], f"rollback {self.host.link('previous').name}", None)

    def ask(self, words):
        return tool.handle(self.host, [], words, None)

    @property
    def volume(self):
        return self.root / "srv/justup_preview"

    def outcomes(self):
        entries = [(entry["request"], entry["outcome"]) for entry in map(json.loads, self.ask("logs audit")["lines"])]
        return [entry for entry in entries if entry[0].split(" ")[0] not in ("status", "logs")]

    @staticmethod
    def failure(code):
        return subprocess.CalledProcessError(1, ("systemd-run",), output=f'{{"restoredBilling":"failed","error":"{code}"}}\n', stderr="The comparison with Stripe failed: cus_secret")

    def with_backup(self, sells=True):
        """A deployed release with a live database, a set of the day and the latest journal."""
        self.install()
        self.deploy(0) if sells else self.deploy_kind("withoutPlus", config=NOT_SELLING)
        for name, content in {"preview.sqlite": database("live"), "preview.sqlite-wal": b"live log", "deletion-journal.jsonl": b"live journal"}.items():
            (self.volume / ("journal" if name.endswith(".jsonl") else "state") / name).write_bytes(content)
        for directory, names in {SET: tuple(tool.SET_FILES), "journal": ("manifest.json", "manifest.sig", "deletion-journal.jsonl")}.items():
            (self.volume / "backups" / directory).mkdir()
            for name in names:
                (self.volume / "backups" / directory / name).write_bytes(packed() if name.endswith(".gz") else b"copied")
        self.commands.clear()

    def started(self):
        return [command[2:] for command in self.commands if command[:2] in (("systemctl", "start"), ("systemctl", "restart"))]

    def failed_comparison(self, code="stripe_refused"):
        """A restore whose database is in place while the comparison failed."""
        self.with_backup()
        self.billing = self.failure(code)
        with self.assertRaises(tool.Refused) as refused:
            self.ask(f"restore {SET} {SET} never")
        self.billing = {"restoredBilling": "checked"}
        self.commands.clear()
        return str(refused.exception)

    def state(self):
        return {path.name: text_of(path) for directory in ("state", "journal") for path in (self.volume / directory).iterdir()}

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
        self.assertEqual((volume / "backups").stat().st_mode & 0o777, 0o700)
        self.assertEqual((volume / "journal").stat().st_mode & 0o777, 0o750)
        self.assertEqual([command[2:] for command in self.commands if command[:2] == ("systemctl", "start")], [(tool.MOUNT,)])

    def test_the_volume_is_created_once_and_only_when_the_disk_has_room(self):
        self.mounted = True
        with self.assertRaisesRegex(tool.Refused, "Something else is mounted"):
            self.install()
        self.mounted, self.free = False, 13 * 1000**3
        with self.assertRaisesRegex(tool.Refused, "13.0 GB free; a Justup volume of 8 GiB needs 13.6 GB"):
            self.install()
        self.assertEqual(([c for c in self.commands if c[0] != "ssh-keygen"], list((self.root / "var/lib").iterdir()), list((self.root / "etc/systemd/system").iterdir())), ([], [], []))
        self.free = 20 * 1000**3
        self.install()
        self.free = 6 * 1000**3
        self.install()
        image = self.root / "var/lib/justup-preview.disk"
        self.assertEqual([command[0] for command in self.commands if command[0] in ("fallocate", "mkfs.ext4")], ["fallocate", "mkfs.ext4"])
        self.assertEqual((image.stat().st_size, image.stat().st_mode & 0o777), (8 * 1024**3, 0o600))
        # An empty file has no file system either, and would never be mounted.
        for size in (2 * 1024**3, 0):
            os.truncate(image, size)
            self.commands.clear()
            for wanted in ((), ("16",)):
                with self.subTest(size=size, wanted=wanted), self.assertRaisesRegex(tool.Refused, "earlier installation"):
                    self.install(0, *wanted)
            self.assertEqual((image.stat().st_size, [c for c in self.commands if c[0] != "ssh-keygen"]), (size, []))

    def test_the_volume_grows_to_the_size_an_installation_names_and_never_shrinks(self):
        image = self.root / "var/lib/justup-preview.disk"
        self.install()
        before = image.stat().st_ino
        self.free = 16 * 1000**3
        with self.assertRaisesRegex(tool.Refused, "16.0 GB free; a Justup volume of 16 GiB needs 16.6 GB"):
            self.install(0, "16")
        self.assertEqual(image.stat().st_size, 8 * 1024**3)
        self.free = 17 * 1000**3
        self.commands.clear()
        self.install(0, "16")
        self.assertEqual((image.stat().st_size, image.stat().st_ino), (16 * 1024**3, before))
        steps = [command for command in self.commands if command[0] in ("fallocate", "mkfs.ext4", "losetup", "resize2fs") or command[:2] in (("systemctl", "start"), ("systemctl", "stop"))]
        looked, filled = ("losetup", "--noheadings", "--output=NAME", f"--associated={image}"), [("losetup", "--set-capacity=/dev/loop3"), ("resize2fs", "/dev/loop3")]
        self.assertEqual(steps, [looked, ("systemctl", "start", tool.MOUNT), looked, ("fallocate", "-l", str(16 * 1024**3), str(image)), *filled])
        # Without the size, or with a smaller one, nothing is written.
        self.commands.clear()
        for size in ((), ("12",)):
            with self.assertRaisesRegex(tool.Refused, "larger than .* never made smaller.*: 16$"):
                self.install(0, *size)
        self.assertEqual([c for c in self.commands if c[0] != "ssh-keygen"], [])
        # An enlargement that was cut off after the file had grown is completed by the same command, also without room for more.
        self.free = 0
        self.install(0, "16")
        self.assertEqual([command for command in self.commands if command[0] in ("fallocate", "losetup", "resize2fs")], [looked, looked, *filled])
        for size in ("7", "08", "16G", "-16", "0", ""):
            with self.subTest(size), self.assertRaisesRegex(tool.Refused, "Usage"):
                self.install(0, size)
        # A disk that filled up on the way leaves a part of a GiB, and the refusal names a size that is accepted.
        self.free, self.cut_off_at = 20 * 1000**3, 18 * 1024**3 + 4096
        with self.assertRaises(subprocess.CalledProcessError):
            self.install(0, "20")
        self.cut_off_at = None
        with self.assertRaisesRegex(tool.Refused, "larger than 16 GiB.*: 19$"):
            self.install(0, "16")
        self.install(0, "19")
        self.assertEqual(image.stat().st_size, 19 * 1024**3)
        # Another file system there is not touched, whether it is a disk or another file behind a loop device.
        for device, loops in (("/dev/sda1", "/dev/loop3\n"), ("/dev/loop4", "/dev/loop3\n"), ("/dev/loop3", ""), ("", "")):
            self.device, self.loops = device, loops
            self.commands.clear()
            with self.subTest(device=device, loops=loops), self.assertRaisesRegex(tool.Refused, "not mounted from"):
                self.install(0, "20")
            # It was looked at before anything was written, and the file did not grow.
            self.assertLessEqual({command[0] for command in self.commands}, {"findmnt", "losetup", "ssh-keygen"})
            self.assertEqual(image.stat().st_size, 19 * 1024**3)
        # The same when it is mounted only by this installation, after the file was found.
        self.device, self.loops = "/dev/sda1", "/dev/loop3\n"
        self.host.mounted = lambda path: ("systemctl", "start", tool.MOUNT) in self.commands
        self.commands.clear()
        with self.assertRaisesRegex(tool.Refused, "not mounted from"):
            self.install(0, "20")
        self.assertFalse([command for command in self.commands if command[0] in ("fallocate", "resize2fs")])
        self.assertEqual(image.stat().st_size, 19 * 1024**3)

    def test_an_installation_enables_nothing_that_a_restart_of_the_host_would_start_too_early(self):
        enabled = lambda: {unit for command in self.commands if command[:2] == ("systemctl", "enable") for unit in command[2:]}
        self.install()
        self.assertEqual(enabled(), {tool.MOUNT, tool.ALERT[0]}, "a restarted host would start services that have no release")
        self.deploy(0)
        self.accepted = {"status": "succeeded"}
        tool.handle(self.host, ["start-ingest"], "", None)
        # An operator stops Justup, as the guide says, and installs again.
        self.commands.clear()
        self.install()
        self.assertEqual(enabled(), {tool.MOUNT, tool.ALERT[0]}, "a restarted host would start what an operator has stopped")

    def test_a_repeated_installation_leaves_stopped_services_stopped(self):
        self.install()
        self.deploy(0)
        for start in (["start-ingest"], ["start-backups", "new-installation"]):
            self.accepted = {"status": "succeeded"}
            tool.handle(self.host, start, "", None)
        self.commands.clear()
        self.install()
        changes = [command[1:] for command in self.commands if command[0] == "systemctl" and command[1] in ("enable", "disable", "start", "stop", "restart")]
        self.assertEqual(changes, [("start", tool.MOUNT), ("enable", tool.MOUNT, tool.ALERT[0])])
        # The next deployment enables all of them again.
        self.commands.clear()
        self.deploy(1)
        enabled = {unit for command in self.commands if command[:2] == ("systemctl", "enable") for unit in command[2:]}
        self.assertLessEqual({*tool.SERVICES, tool.INGEST[0], tool.BACKUP[0]}, enabled)

    @unittest.skipUnless(os.environ.get("JUSTUP_TEST_NODE"), "only the CI machine mounts volumes")
    def test_a_mounted_volume_grows_for_real_while_a_database_is_written(self):
        sudo = lambda *command, **options: subprocess.run(["sudo", "-n", *command], check=True, capture_output=True, text=True, timeout=120).stdout
        host = tool.Host(root=self.root, run=sudo)
        host.volume.mkdir(parents=True)
        image, database, written, stop = host.path(tool.IMAGE), host.volume / "written.sqlite", [], threading.Event()
        mount = lambda: sudo("mount", "-o", "loop,nodev,nosuid,noatime", str(image), str(host.volume))
        size = lambda: (lambda s: s.f_blocks * s.f_frsize / tool.GIB)(os.statvfs(host.volume))

        def write():
            with contextlib.closing(sqlite3.connect(database)) as db:
                db.execute("PRAGMA journal_mode=WAL")
                db.execute("CREATE TABLE written(id INTEGER PRIMARY KEY, body BLOB NOT NULL)")
                while not stop.is_set():
                    with db:
                        db.execute("INSERT INTO written(body) VALUES(randomblob(20000))")
                    written.append(None)
                    time.sleep(0.002)

        def wait_for_writes():
            more, deadline = len(written) + 20, time.monotonic() + 30
            while len(written) < more:
                if writer.done():
                    writer.result()
                self.assertFalse(writer.done(), "the writer ended early")
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.01)

        host.create_image(tool.GIB)
        mount()
        try:
            host.fill_image(tool.GIB)
            self.assertLess(size(), 1)
            sudo("chown", str(os.getuid()), str(host.volume))
            with ThreadPoolExecutor(1) as pool:
                writer = pool.submit(write)
                try:
                    wait_for_writes()
                    before = len(written)
                    host.fill_image(2 * tool.GIB)
                    during = len(written) - before
                    wait_for_writes()
                finally:
                    stop.set()
                writer.result()
            self.assertGreater(during, 0)
            self.assertGreater(size(), 1.8)
            # Cut off after the file grew, and the host started again: the volume mounts with its old size, and the same command completes it.
            sudo("fallocate", "-l", str(3 * tool.GIB), str(image))
            sudo("umount", str(host.volume))
            mount()
            self.assertLess(size(), 2)
            host.fill_image(3 * tool.GIB)
            self.assertGreater(size(), 2.7)
            with contextlib.closing(sqlite3.connect(database)) as db:
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
                self.assertEqual(db.execute("SELECT count(*) FROM written WHERE length(body)=20000").fetchone(), (len(written),))
        finally:
            sudo("umount", str(host.volume))
        sudo("e2fsck", "-f", "-n", str(image))

    def test_the_key_that_signs_backups_is_created_once(self):
        first, again = self.install()["backupPublicKey"], self.install()["backupPublicKey"]
        self.assertRegex(first, "^[a-f0-9]{64}$")
        self.assertEqual(again, first)
        self.assertEqual((self.root / "etc/justup/backup-signing.pem").stat().st_mode & 0o777, 0o600)

    def test_backups_start_only_when_root_says_which_database_this_is(self):
        self.install()
        with self.assertRaisesRegex(tool.Refused, "Deploy a release"):
            tool.handle(self.host, ["start-backups", "new-installation"], "", None)
        started = lambda: [command for command in self.commands if command[1] in ("start", "enable") and tool.BACKUP[0] in command]
        self.deploy(0)
        with self.assertRaisesRegex(tool.Refused, "first ingest run is accepted"):
            tool.handle(self.host, ["start-backups", "new-installation"], "", None)
        self.assertEqual(started(), [])
        self.accepted = {"status": "succeeded"}
        with self.assertRaisesRegex(tool.Refused, "Usage"):
            tool.handle(self.host, ["start-backups", "yes"], "", None)
        with self.assertRaisesRegex(tool.Refused, "Send one of"):
            tool.handle(self.host, [], "start-backups restored", None)
        tool.handle(self.host, ["start-backups", "new-installation"], "", None)
        self.assertEqual(started(), [("systemctl", "enable", tool.BACKUP[0]), ("systemctl", "start", tool.BACKUP[0])])
        self.commands.clear()
        self.deploy(1)
        self.install(1)
        self.assertEqual([command[1] for command in started()], ["enable", "start"])

    def test_the_first_ingest_waits_for_root_and_an_activation_starts_no_run(self):
        self.install()
        with self.assertRaisesRegex(tool.Refused, "Deploy a release"):
            tool.handle(self.host, ["start-ingest"], "", None)
        started = lambda: [command for command in self.commands if command[1] in ("start", "enable") and set(tool.INGEST) & set(command)]
        self.deploy(0)
        self.assertEqual(started(), [])
        with self.assertRaisesRegex(tool.Refused, "Send one of"):
            tool.handle(self.host, [], "start-ingest", None)
        tool.handle(self.host, ["start-ingest"], "", None)
        self.assertEqual(started(), [("systemctl", "enable", tool.INGEST[0]), ("systemctl", "start", tool.INGEST[0]), ("systemctl", "start", "--no-block", tool.INGEST[1])])
        self.commands.clear()
        self.deploy(1)
        self.back()
        self.assertEqual([command for command in started() if command[1] == "start"], [("systemctl", "start", tool.ALERT[0], tool.INGEST[0])] * 2)

    def test_a_member_that_justup_did_not_make_is_refused_by_name_and_left(self):
        with mock.patch.object(tool.grp, "getgrnam") as group, mock.patch.object(tool.pwd, "getpwall") as users:
            group.side_effect = KeyError
            self.assertEqual(tool.Host.members("justup-backup"), set())
            group.side_effect = lambda name: SimpleNamespace(gr_gid=900, gr_mem=["added"])
            users.return_value = [SimpleNamespace(pw_name=name, pw_gid=gid) for name, gid in (("first", 900), ("other", 901))]
            self.assertEqual(tool.Host.members("justup-backup"), {"added", "first"})
        # What the installer itself puts there.
        lines = [line.split() for line in (HERE / "justup.sysusers.conf").read_text().splitlines()]
        made = {group: {line[1] for line in lines if line[0] == "u" and line[1] == group or line[0] == "m" and line[2] == group} for group in tool.MEMBERS}
        self.assertEqual(made, tool.MEMBERS)
        self.assertEqual({line[2] for line in lines if line[0] == "m"} - set(tool.MEMBERS), set())
        for group in tool.MEMBERS:
            self.members = {**made, group: made[group] | {"murmur"}}
            self.commands.clear()
            with self.subTest(group), self.assertRaisesRegex(tool.Refused, f"murmur is in {group}[.]"):
                self.install()
            self.assertEqual(([path for path in self.root.rglob("*") if path.is_file() and not any(part in str(path) for part in ("release-", "statement-", "release-signers"))],
                              [c for c in self.commands if c[0] != "ssh-keygen"]), ([], []))
        self.members = made
        self.install()
        self.deploy(0)
        self.members = {**made, "justup-preview-state": made["justup-preview-state"] | {"murmur"}}
        for request in (lambda: self.deploy(1), lambda: tool.handle(self.host, ["check-network"], "", None)):
            with self.assertRaisesRegex(tool.Refused, "murmur is in justup-preview-state"):
                request()
        self.members = made
        self.deploy(1)

    def test_install_refuses_an_earlier_installation_and_leaves_it(self):
        old = self.root / "etc/systemd/system/justup-preview-model.service"
        old.write_text("[Service]\n")
        with self.assertRaisesRegex(tool.Refused, "justup-preview-model.service"):
            self.install()
        self.assertTrue(old.exists())
        self.assertEqual([c for c in self.commands if c[0] != "ssh-keygen"], [])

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
        self.back()
        used = [command for command in self.commands if command[0] == "systemctl"]
        self.assertTrue(used)
        for command in used:
            self.assertLessEqual(set(command[2:]), {*tool.MANAGED, tool.ACCEPTED_DROPS})
        self.assertEqual(tool.ACCEPTED_DROPS.replace("*", ""), "justup-ingest-accept-drop@.service")
        self.assertIn("justup-ingest-accept-drop@.service", tool.UNITS)
        self.assertEqual({command[0] for command in self.commands}, {"systemctl", "systemd-run", "ip", "visudo", "systemd-sysusers", "journalctl", "openssl", "ssh-keygen", "fallocate", "mkfs.ext4", "findmnt", "losetup", "resize2fs"})

    def test_rollback_returns_to_the_previous_release(self):
        self.install()
        self.deploy(0)
        self.deploy(1)
        status = self.back()
        self.assertEqual((status["current"]["buildId"], status["previous"]["buildId"]), (RELEASES[0][1], RELEASES[1][1]))

    def test_a_rollback_sent_twice_stays_at_the_release_it_named(self):
        self.install()
        with self.assertRaisesRegex(tool.Refused, "no previous release"):
            self.ask("rollback 20260101T000001Z-aaaaaaaaaaaa")
        first = self.deploy(0)["current"]["slot"]
        second = self.deploy(1)["current"]["slot"]
        request = f"rollback {first}"
        self.ask(request)
        self.commands.clear()
        status = self.ask(request)
        self.assertEqual((status["current"]["slot"], status["previous"]["slot"]), (first, second))
        self.assertEqual({command[1] for command in self.commands}, {"is-active"})
        with self.assertRaisesRegex(tool.Refused, f"The previous release is {second}"):
            self.ask("rollback 20260101T000001Z-aaaaaaaaaaaa")
        # The same build with another configuration is another release.
        self.deploy(0)
        self.assertEqual(self.ask(request)["current"]["slot"], first)

    def test_a_release_made_for_other_units_is_named_but_can_still_run(self):
        self.install()
        self.deploy(0)
        self.assertEqual(self.ask("status")["current"]["differsFromInstalled"], [])
        unit = self.volume / "releases" / self.host.link("current").name / "units/justup-preview-api.service"
        unit.write_text(unit.read_text() + "# earlier\n")
        with mock.patch("sys.stderr", new_callable=io.StringIO) as note:
            status = self.deploy(1)
        self.assertIn("other versions of /etc/systemd/system/justup-preview-api.service", note.getvalue())
        self.assertEqual(status["previous"]["differsFromInstalled"], ["/etc/systemd/system/justup-preview-api.service"])
        self.back()
    def api_opened_by(self):
        """Whether the API, which reads identity.env after api.env, would open sign-in and search."""
        slot = self.host.link("current")
        return tool.settings((slot / "config/api.env").read_bytes() + b"\n" + (slot / "identity.env").read_bytes())["JUSTUP_POLICIES_REVIEWED"] == "true"

    def open_first(self):
        self.install()
        self.deploy(0)
        self.ask(f"open {RELEASES[0][1]}")

    def test_a_first_release_starts_closed_and_only_open_opens_it(self):
        self.install()
        status = self.deploy(0)
        self.assertEqual((status["open"], status["wasOpen"], self.api_opened_by()), (False, False, False))
        with self.assertRaisesRegex(tool.Refused, "Only the release that runs"):
            self.ask(f"open {RELEASES[1][1]}")
        # A closed site stays closed, with the same notices too.
        self.assertEqual((self.deploy(1)["open"], self.back()["open"]), (False, False))
        self.assertFalse((self.volume / tool.WAS_OPEN).exists())
        self.commands.clear()
        status = self.ask(f"open {RELEASES[0][1]}")
        self.assertEqual((status["open"], status["wasOpen"], self.api_opened_by()), (True, True, True))
        self.assertEqual(self.started(), [tool.SERVICES[:1]])

    def test_an_open_site_stays_open_only_with_the_same_notices(self):
        self.open_first()
        self.assertEqual((self.deploy(1)["open"], self.back()["open"]), (True, True))
        self.assertEqual(self.deploy_kind("changed", config=approving("changed"))["open"], False)
        self.assertEqual(self.ask(f"open {BUILDS['changed'][1]}")["open"], True)
        # The way back has other notices too, although this release was open before.
        status = self.back()
        self.assertEqual((status["open"], status["wasOpen"], self.api_opened_by()), (False, True, False))
        self.assertEqual(self.ask(f"open {RELEASES[0][1]}")["open"], True)

    def test_the_configuration_can_keep_the_site_closed(self):
        closed = replaced("api.env", "JUSTUP_POLICIES_REVIEWED=true", "JUSTUP_POLICIES_REVIEWED=false")
        self.install()
        self.deploy(0, config=closed)
        with self.assertRaisesRegex(tool.Refused, "configuration keeps the site closed"):
            self.ask(f"open {RELEASES[0][1]}")
        self.assertFalse((self.volume / tool.WAS_OPEN).exists())
        # The way back to an open release from one that the configuration closes stays closed.
        self.deploy(0)
        self.ask(f"open {RELEASES[0][1]}")
        self.assertEqual((self.deploy(1, config=closed)["open"], self.back()["open"]), (False, False))

    def test_close_closes_at_once_and_keeps_the_mark(self):
        self.open_first()
        self.mails.clear()
        self.commands.clear()
        states = []
        self.on_mail = lambda command: states.append(self.api_opened_by())
        status = self.ask("close")
        self.assertEqual((status["open"], status["wasOpen"], self.started()[0], states[0]), (False, True, tool.SERVICES[:1], False))
        self.assertRegex("".join(self.mails), rf"close: started\n.*close: closing sign-in and search of build {RELEASES[0][1]}[^$]*close: done")
        self.assertEqual((self.deploy(1)["open"], self.back()["open"]), (False, False))
        # The answer is the one of the running API, not of the mark.
        self.ask(f"open {RELEASES[0][1]}")
        version = self.host.version
        self.host.version = lambda slot: {**version(slot), "open": True}
        with self.assertRaisesRegex(tool.Refused, "marked as closed, but"):
            self.ask("close")
        self.host.version = version
        # What does not start is closed all the same.
        self.ask(f"open {RELEASES[0][1]}")
        self.broken = {RELEASES[0][1]}
        with self.assertRaisesRegex(tool.Refused, "marked as closed, but"):
            self.ask("close")
        self.assertFalse(self.api_opened_by())

    def test_opening_is_mailed_before_it_happens(self):
        self.install()
        self.deploy(0)
        self.mails.clear()
        states = []
        self.on_mail = lambda command: states.append(self.host.status()["open"])
        self.ask(f"open {RELEASES[0][1]}")
        self.assertEqual(states, [False, True])
        self.assertIn(f"open {RELEASES[0][1]}: opening sign-in and search of build {RELEASES[0][1]}", self.mails[0])
        self.assertIn((f"open {RELEASES[0][1]}", "done"), self.outcomes())

    def test_an_opening_that_fails_closes_again_and_leaves_the_mark(self):
        refusing, interrupted = subprocess.CalledProcessError(1, ("systemctl",)), tool.Interrupted(15)
        for name, failure, error in (("version", refusing, tool.Refused), ("version", interrupted, tool.Interrupted), ("systemctl", refusing, tool.Refused)):
            with self.subTest(name=name, error=error):
                self.setUp()
                self.install()
                self.deploy(0)
                works = getattr(self.host, name)

                def failing(*args):
                    # Healthy before the opening, and not once the release is no longer marked as closed.
                    if self.api_opened_by():
                        raise failure
                    return works(*args)

                setattr(self.host, name, failing)
                with self.assertRaises(error):
                    self.ask(f"open {RELEASES[0][1]}")
                setattr(self.host, name, works)
                self.assertEqual((self.host.status()["open"], self.host.status()["wasOpen"], self.api_opened_by()), (False, True, False))
                self.assertEqual(self.ask(f"open {RELEASES[0][1]}")["open"], True)

    def test_a_site_that_is_not_healthy_is_not_opened(self):
        self.install()
        self.deploy(0)
        self.broken = {RELEASES[0][1]}
        with self.assertRaisesRegex(tool.Refused, "nothing was opened"):
            self.ask(f"open {RELEASES[0][1]}")
        self.assertEqual(((self.volume / tool.WAS_OPEN).exists(), self.api_opened_by(), self.api_open), (False, False, False))

    def test_only_exactly_true_does_without_the_closed_line(self):
        self.install()
        # systemd drops the space, so for the API this is `true`.
        self.deploy(0, config=replaced("api.env", "JUSTUP_POLICIES_REVIEWED=true", "JUSTUP_POLICIES_REVIEWED=true "))
        slot = self.host.link("current")
        self.assertIn(tool.CLOSED, (slot / "identity.env").read_text())
        with self.assertRaisesRegex(tool.Refused, "configuration keeps the site closed"):
            self.ask(f"open {RELEASES[0][1]}")
        self.host.set_closed(slot, False)
        self.assertIn(tool.CLOSED, (slot / "identity.env").read_text())

    def test_status_says_unknown_when_the_api_does_not_do_what_the_release_is_marked_as(self):
        self.open_first()
        # A `close` that was cut off before the restart.
        self.host.keep_closed()
        self.assertEqual((self.ask("status")["open"], self.api_open), ("unknown", True))
        self.assertEqual((self.ask("close")["open"], self.api_open), (False, False))
        self.version_error = ConnectionRefusedError()
        self.assertEqual(self.ask("status")["open"], "unknown")
        self.version_error = None
        self.host.mounted = lambda path: False
        status = self.host.status()
        self.assertEqual((status["open"], status["wasOpen"]), ("unknown", None))

    def test_close_goes_on_without_a_line_and_says_when_it_cannot_close(self):
        self.open_first()
        audit, write = self.host.audit, self.host.write

        def full(*args):
            raise OSError(28, "No space left on device")

        self.host.audit = full
        with mock.patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual((self.ask("close")["open"], self.api_open), (False, False))
        self.host.audit = audit
        self.ask(f"open {RELEASES[0][1]}")
        self.host.write = full
        with self.assertRaisesRegex(tool.Refused, "nothing was closed. As root, stop the API"):
            self.ask("close")
        self.host.write = write

    def test_a_restore_that_does_not_become_healthy_stops_the_site_again(self):
        for replaced_database in (True, False):
            with self.subTest(replaced_database=replaced_database):
                self.setUp()
                self.with_backup()
                self.ask(f"open {RELEASES[0][1]}")
                self.broken = {RELEASES[0][1]}
                if not replaced_database:
                    application = self.host.application
                    self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
                    self.host.application = lambda *words, **options: {"stripe": "none"} if words[0] == "find-stripe" else application(*words, **options)
                with self.assertRaisesRegex(tool.Refused, "not become healthy"):
                    self.ask(f"restore {SET} {SET} never")
                self.assertEqual((self.ask("status")["restoreUnfinished"], self.ask("status")["open"], self.api_open), (True, "unknown", None))
                verbs = [command[1] for command in self.commands if tool.SERVICES[1] in command and command[1] in ("enable", "disable", "restart", "stop")]
                self.assertEqual(verbs, ["disable", "stop", "restart", "disable", "stop"])
                closed = self.ask("close")
                self.assertEqual((closed["open"], self.api_open), ("unknown", None))
                self.assertRegex(closed["next"], "^Nothing runs.*check-billing")
                self.broken = set()
                self.ask("check-billing")
                self.assertEqual((self.ask("status")["open"], self.api_open), (False, False))

    def test_a_restore_that_was_cut_off_at_its_end_starts_the_api_anew(self):
        for ending in (tool.Interrupted(15), subprocess.CalledProcessError(1, ("systemctl",))):
            with self.subTest(ending=ending):
                self.setUp()
                self.with_backup()
                self.ask(f"open {RELEASES[0][1]}")
                systemctl = self.host.systemctl

                def failing(verb, *units, **options):
                    if verb == "enable":
                        raise ending
                    return systemctl(verb, *units, **options)

                self.host.systemctl = failing
                with self.assertRaises(type(ending)):
                    self.ask(f"restore {SET} {SET} never")
                self.host.systemctl = systemctl
                self.assertEqual((self.ask("status")["restoreUnfinished"], self.api_open), (True, None))
                # As after a kill, when nothing could stop what had been started.
                self.api_open = True
                self.assertEqual((self.ask("close")["open"], self.api_open), ("unknown", None))
                self.api_open = True
                self.ask("check-billing")
                self.assertEqual((self.ask("status")["open"], self.api_open), (False, False))

    def test_a_restore_that_cannot_stop_the_site_again_says_so(self):
        self.failed_comparison()
        self.broken = {RELEASES[0][1]}
        systemctl = self.host.systemctl

        def failing(verb, *units, **options):
            if verb == "stop":
                raise subprocess.CalledProcessError(1, ("systemctl",))
            return systemctl(verb, *units, **options)

        self.host.systemctl = failing
        for request in ("check-billing", "close"):
            with self.assertRaisesRegex(tool.Refused, "systemctl stop failed. As root, stop it: systemctl disable --now"):
                self.ask(request)
        self.assertTrue(self.ask("status")["restoreUnfinished"])

    def test_a_kill_at_any_step_of_open_never_leaves_an_open_site_without_its_mark(self):
        class Killed(BaseException):
            pass

        for step in range(1, 40):
            with self.subTest(step=step):
                self.setUp()
                self.install()
                self.deploy(0)
                remaining = [step]

                def dying(call):
                    def attempt(*args, **options):
                        # From the kill on, nothing this process does takes effect.
                        remaining[0] -= 1
                        if remaining[0] <= 0:
                            raise Killed
                        return call(*args, **options)
                    return attempt

                for name in ("write", "sync", "systemctl", "audit"):
                    setattr(self.host, name, dying(getattr(self.host, name)))
                killed = False
                try:
                    self.host.open_site(RELEASES[0][1])
                except Killed:
                    killed = True
                marked = (self.volume / tool.WAS_OPEN).exists()
                self.assertTrue(marked or not self.api_open and not self.api_opened_by())
                if not killed:
                    break
                self.host = self.make_host()
                self.commands.clear()
                self.assertEqual(self.ask(f"open {RELEASES[0][1]}")["open"], True)
                self.assertIn(tool.SERVICES[:1], self.started(), "The API restarts, whatever the mark in the release said")
        self.assertFalse(killed)
        self.assertGreater(step, 6)

    def test_an_activation_that_was_cut_off_is_not_opened(self):
        self.open_first()
        good = self.host.link("current")
        for kind, config, opens in (("changed", approving("changed"), False), ("second", CONFIG, True)):
            with self.subTest(kind):
                activating = self.host.set_activating
                # As after a kill: the new release is current and has not proved healthy.
                self.host.set_activating = lambda value: activating(True)
                self.deploy_kind(kind, config=config)
                self.host = self.make_host()
                self.assertEqual((self.host.status()["activating"], self.host.status()["open"]), (True, opens))
                with self.assertRaisesRegex(tool.Refused, "proves healthy first"):
                    self.ask(f"open {BUILDS[kind][1]}")
                # The site may serve the notices of the closed release by now, so the good one does not return open.
                self.assertEqual((self.back()["open"], self.host.link("current")), (opens, good))
                self.ask(f"open {RELEASES[0][1]}")

    def test_a_failed_activation_returns_to_an_open_release_as_it_was(self):
        self.open_first()
        self.broken = {BUILDS["changed"][1]}
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.deploy_kind("changed", config=approving("changed"))
        self.assertEqual((self.host.status()["open"], self.api_opened_by()), (True, True))

    def test_nothing_opens_during_a_restore_and_close_starts_nothing(self):
        self.failed_comparison()
        with self.assertRaisesRegex(tool.Refused, "A restore has not ended"):
            self.ask(f"open {RELEASES[0][1]}")
        self.assertFalse((self.volume / tool.WAS_OPEN).exists())
        self.ask("check-billing")
        self.ask(f"open {RELEASES[0][1]}")
        # An open site comes back open from a restore, unless it was closed meanwhile or got other notices.
        for change, opens in ((lambda: None, True), (lambda: self.ask("close"), False), (lambda: self.deploy_kind("changed", config=approving("changed")), False)):
            self.ask(f"open {RELEASES[0][1]}")
            self.billing = self.failure("stripe_refused")
            with self.assertRaisesRegex(tool.Refused, "comparison with Stripe failed"):
                self.ask(f"restore {SET} {SET} never {self.ask('status')['lastRestore']['endedAt']}")
            self.billing = {"restoredBilling": "checked"}
            self.commands.clear()
            change()
            self.assertEqual(self.started(), [])
            self.ask("check-billing")
            self.assertEqual((self.ask("status")["open"], self.api_opened_by()), (opens, opens))

    def test_a_restore_ends_closed_while_somebody_pays_whom_the_database_does_not_know(self):
        unmatched = {"restoredBilling": "checked", "unmatchedSubscriptions": [{"subscription": "sub_1", "customer": "cus_1"}]}
        closed = {**unmatched, "next": "Sign-in and search are closed, because somebody pays whom the database does not know. Handle unmatchedSubscriptions, then send open"}
        for deploys in (False, True):
            with self.subTest(deploys=deploys):
                self.setUp()
                self.with_backup()
                self.ask(f"open {RELEASES[0][1]}")
                synced, sync, finish = [], self.host.sync, self.host.finish_restore
                self.host.sync = lambda directory: (synced.append(directory), sync(directory))
                # The mark is on disk before anything starts.
                self.host.finish_restore = lambda: (self.assertIn(self.host.link("current"), synced), self.assertEqual(self.started(), []), finish())[-1]
                self.billing = unmatched
                self.commands.clear()
                if deploys:
                    self.billing = self.failure("stripe_refused")
                    with self.assertRaises(tool.Refused):
                        self.ask(f"restore {SET} {SET} never")
                    self.billing = unmatched
                    self.deploy(1)
                    self.assertEqual(self.ask("check-billing"), closed)
                else:
                    self.assertEqual(self.ask(f"restore {SET} {SET} never")["billing"], closed)
                self.assertEqual((self.ask("status")["open"], self.api_opened_by()), (False, False))
                build = RELEASES[int(deploys)][1]
                self.assertEqual((self.deploy(1 - int(deploys))["open"], self.back()["open"]), (False, False))
                self.assertEqual(self.ask(f"open {build}")["open"], True)
                self.host.finish_restore = finish
                # With no restore open the comparison only prints the list.
                self.assertEqual(self.ask("check-billing"), unmatched)
                self.assertEqual((self.ask("status")["open"], self.api_opened_by()), (True, True))

    def test_a_restore_that_did_nothing_leaves_an_open_site_open(self):
        self.with_backup()
        self.ask(f"open {RELEASES[0][1]}")
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
        application = self.host.application
        self.host.application = lambda *words, **options: {"stripe": "none"} if words[0] == "find-stripe" else application(*words, **options)
        with self.assertRaisesRegex(tool.Refused, "set_damaged"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.ask("status")["open"], self.ask("status")["restoreUnfinished"], self.api_opened_by()), (True, False, True))

    def test_a_start_after_a_restore_writes_the_mark_of_an_open_release(self):
        self.failed_comparison()
        self.host.set_closed(self.host.link("current"), False)
        self.ask("check-billing")
        self.assertTrue((self.volume / tool.WAS_OPEN).exists())

    def test_the_database_of_another_host_counts_as_opened(self):
        restore = self.lost_host()
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
        application = self.host.application
        self.host.application = lambda *words, **options: {"stripe": "unknown"} if words[0] == "find-stripe" else application(*words, **options)
        with self.assertRaises(tool.Refused):
            restore(*self.extracted)
        self.assertFalse((self.volume / tool.WAS_OPEN).exists())
        self.answer = {"event": "restore", "status": "succeeded"}
        restore(*self.extracted)
        self.assertTrue((self.volume / tool.WAS_OPEN).exists())
        self.deploy(0)
        self.ask("check-billing")
        self.assertEqual(self.ask("status")["open"], False)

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
        self.assertEqual(self.commands[-1], ("systemctl", "stop", *tool.INGEST, tool.ACCEPTED_DROPS, *tool.SERVICES))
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
            "manifest does not match": lambda: tool.handle(self.host, [], f"deploy {'a' * 64}", self.signed_request(archive.read_bytes(), "a" * 64)),
            "tunnel.env is missing": lambda: self.deploy(config={name: value for name, value in CONFIG.items() if name != "tunnel.env"}),
            "JUSTUP_BUILD_ID is not a setting of api.env": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + f"JUSTUP_BUILD_ID={build}\n".encode()}),
            "JUSTUP_POLICY_ASSET_PROOF is not a setting of api.env": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + b"JUSTUP_POLICY_ASSET_PROOF={}\n"}),
            "has a line that is not a setting": lambda: self.deploy(config={**CONFIG, "api.env": CONFIG["api.env"] + b"export X=1\n"}),
            "Unexpected entry in the request: ../escape": lambda: self.deploy(extra=[("../escape", b"")]),
            "other is not a configuration file": lambda: self.deploy(config={**CONFIG, "other": b""}),
            "could not be stored|lacks files|ends early": lambda: tool.handle(self.host, [], f"deploy {build}", self.signed_request(archive.read_bytes()[:-2000], build)),
        }
        for message, act in cases.items():
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message):
                act()
        self.assertEqual(self.slots(), [])
        self.assertEqual([c for c in self.commands if c[0] != "ssh-keygen"], [])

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
            "GEMINI_API_KEY is missing in runner.env": replaced("runner.env", "GEMINI_API_KEY=", "# "),
            "JUSTUP_MAIL_MAX_DAILY is missing in runner.json": without("signInMail", "maxDaily"),
            "JUSTUP_SIGN_IN_CODE_KEY is missing in runner.json, JUSTUP_SIGN_IN_RESEND_API_KEY is missing in runner.json": {**CONFIG, "runner.json": json.dumps({key: value for key, value in runner.items() if key != "signInMail"}).encode()},
            "JUSTUP_STRIPE_MODE is missing in runner.json": {**CONFIG, "runner.json": json.dumps({key: value for key, value in runner.items() if key != "stripeBilling"}).encode()},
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
        off = "\n".join(line.replace("=true", "=false").replace("=live", "=off") if not line.startswith("JUSTUP_POLICIES") else line for line in CONFIG["api.env"].decode().splitlines()
                        if not line.startswith(("JUSTUP_STRIPE_A", "JUSTUP_STRIPE_P", "JUSTUP_STRIPE_W")))
        runner = json.loads(CONFIG["runner.json"])
        config = {**CONFIG, "api.env": f"{off}\n".encode(), "runner.env": b"", "runner.json": json.dumps({key: runner[key] for key in ("dbPath", "sharedState", "signInMail")}).encode()}
        with self.assertRaisesRegex(tool.Refused, "describe Plus, but JUSTUP_STRIPE_MODE is off"):
            self.deploy(0, config=config)
        config["api.env"] = config["api.env"].replace(BUILDS["first"][2].encode(), BUILDS["withoutPlus"][2].encode())
        self.deploy_kind("withoutPlus", config=config)
        self.assertIs(self.active_proof()["plus"], False)

    def test_a_site_that_sells_needs_the_notices_with_plus(self):
        self.install()
        with self.assertRaisesRegex(tool.Refused, "do not describe Plus, but JUSTUP_STRIPE_MODE is on"):
            self.deploy_kind("withoutPlus", config=approving("withoutPlus"))
        self.assertEqual(self.slots(), [])

    def deploy_kind(self, kind, **options):
        archive, build, _ = BUILDS[kind]
        return tool.handle(self.host, [], f"deploy {build}", self.signed_request(archive.read_bytes(), build, **options))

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
        self.assertEqual(set(first), {"origin", "sourceCommit", "assetsSha256", "plus", "locales"})
        # New notices need a new approval; the old release keeps the one it was deployed with.
        with self.assertRaisesRegex(tool.Refused, f"not the approved ones.*JUSTUP_NOTICES_SHA256 to {BUILDS['changed'][2]}"):
            self.deploy_kind("changed")
        self.assertEqual(self.active_proof(), first)
        self.deploy_kind("changed", config=approving("changed"))
        self.assertEqual(self.active_proof()["sourceCommit"], "c" * 40)
        self.assertNotEqual(self.active_proof()["locales"], first["locales"])
        self.back()
        self.assertEqual(self.active_proof(), first)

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
                        self.deploy(1) if action == "deploy" else self.back()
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
            inner = self.signed_request(gzip.compress(extended(kind) + bytes(1024)), RELEASES[0][1])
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
            host.request(slot, "version")
        self.assertLess(time.monotonic() - started, 3)

    def test_a_redirect_of_the_api_is_not_followed(self):
        asked = []

        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                self.send_response(int(self.path[-3:]) if len(asked) == 1 else 200)
                self.send_header("Location", "/elsewhere")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        slot = self.root / "slot"
        (slot / "config").mkdir(parents=True)
        (slot / "config/api.env").write_text("JUSTUP_TRUSTED_INGRESS_SECRET=synthetic\n")
        host = tool.Host(root=self.root, api=f"http://127.0.0.1:{server.server_port}")
        for code in (301, 302, 303, 307, 308):
            asked.clear()
            with self.subTest(code), self.assertRaises(urllib.error.HTTPError) as raised:
                host.request(slot, str(code))
            raised.exception.close()
            self.assertEqual(asked, [f"/api/v1/{code}"])

    def test_a_release_with_an_endless_list_of_settings_is_refused(self):
        slot = self.root / "slot"
        slot.mkdir()
        (slot / tool.SETTINGS).write_bytes(b" " * (tool.SETTINGS_LIMIT + 1))
        with self.assertRaisesRegex(tool.Refused, "more than 64 KiB"):
            self.host.place_config(slot, CONFIG, {})

    def test_an_earlier_failure_does_not_hold_back_a_start(self):
        self.install()
        self.deploy(0)
        verbs = [command[1:] for command in self.commands if command[0] == "systemctl"]
        for unit in tool.SERVICES:
            self.assertLess(verbs.index(("reset-failed", unit)), verbs.index(("restart", *tool.SERVICES)))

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
        for unit in ("systemd-journald.service", "jobseek-lightpanda-network.service", "murmur.service", "cloudflared.service", "docker.service", "justup-other.service", "justup-ingest-accept-drop@x.service", "justup-ingest-accept-drop@0.service", "justup-*.service"):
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
        # systemd ignores the spaces, takes the last user, and joins a line that ends with a backslash to the next one.
        for change in ("  ExecStart=/bin/sh", "User = root", "\tUser=root", "SupplementaryGroups=docker", "SupplementaryGroups = justup-preview-state docker",
                       "BindPaths=/etc:/var/tmp", "BindPaths=/srv/justup_preview/tmp/api:/etc", "ReadWritePaths=/srv/justup_preview/state /etc", "ReadWritePaths=/srv/justup_preview/../../etc",
                       "EnvironmentFile=-/etc/environment", "AmbientCapabilities=CAP_NET_ADMIN", "BindReadOnlyPaths=/root", "TTYPath=/dev/tty1", "# note \\\nUser=root", "\u00a0User=root", "[Install]\nAlias=docker.service", "StandardOutput=file:/etc/passwd", "StandardError=append:/root/x", "NoNewPrivileges=no", "ProtectSystem=", "SystemCallFilter=", "SystemCallFilter=@mount", "IPAddressDeny=", "RestrictNamespaces=no", "InaccessiblePaths=",
                       "ExecStart=/srv/justup_preview/current/runtime/bin/node other.mjs", "[Nothing]\nUser=root", "IPAddressAllow=any", "IPAddressAllow=127.0.0.1/32 0.0.0.0/0", "KillMode=none", "KillMode=process"):
            with self.subTest(change), self.assertRaises(tool.Refused):
                tool.check_unit("justup-preview-api.service", api.replace("[Service]", f"[Service]\n{change}"))
        tool.check_unit("justup-preview-api.service", api.replace("User=", "  User = "))
        # systemd ignores a setting in a section where it does not belong, and would start the service as root.
        user = "User=justup-preview-api\n"
        for section in ("Unit", "Install", "Nothing"):
            text = api.replace(user, "") + f"[{section}]\n{user}"
            with self.subTest(section), self.assertRaisesRegex(tool.Refused, rf"User in \[{section}\]"):
                tool.check_unit("justup-preview-api.service", text)
        for text, message in ((user + api, r"User in \[None\]"), (api.replace(user, ""), "own Justup user"), (re.sub("ExecStart=.*\n", "", api), "exactly one program"),
                              # systemd reads what follows a semicolon as a second command.
                              (re.sub("(?m)^(ExecStart=.*)$", r"\1 ; /bin/sh -c id", api), "outside the release"),
                              (api.replace("ExecStart=/srv/justup_preview/current/", "ExecStart=/srv/justup_preview/current/../../../bin/"), "outside the release"),
                              (api.replace("-/run/docker.sock ", ""), "must hide")):
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message):
                tool.check_unit("justup-preview-api.service", text)
        for path in [path for directory in (HERE, HERE / "../ingest") for path in directory.glob("*.service")]:
            for key in {**tool.HARDENING, **tool.HARDENING_OF.get(path.name, {})}:
                with self.subTest(f"{path.name} without {key}"), self.assertRaises(tool.Refused):
                    tool.check_unit(path.name, re.sub(rf"(?m)^{key}=.*\n", "", path.read_text()))
        mount = (HERE / tool.MOUNT).read_text()
        with self.assertRaisesRegex(tool.Refused, "opens more"):
            tool.check_unit(tool.MOUNT, mount.replace("nodev,nosuid,", ""))
        for text in (re.sub("Options=.*\n", "", mount), re.sub("(Options=.*\n)", r"\1\1", mount)):
            with self.assertRaisesRegex(tool.Refused, "mount options once"):
                tool.check_unit(tool.MOUNT, text)
        accepting = (HERE / "../ingest" / tool.ACCEPT_DROP).read_text()
        tool.check_unit(tool.ACCEPT_DROP, accepting)
        with self.assertRaises(tool.Refused):
            tool.check_unit(tool.ACCEPT_DROP, accepting.replace("[Service]", "[Service]\nExecStopPost=/usr/bin/rm -f /srv/justup_preview/x"))
        # Systemd runs a command with one of these before its path as root, outside the sandbox, or in another way than it looks.
        for path in [path for directory in (HERE, HERE / "../ingest") for path in directory.glob("*.service")]:
            text = path.read_text()
            command = re.search("(?m)^ExecStart=(.*)$", text)[1]
            for prefix in ("+", "!", "!!", "-", "@", ":", "|", "-+", "+-", "@!", ":+", " +", "+ "):
                # Systemd ignores spaces at the start of a line and around the name.
                for before, after in (("", ""), (" ", ""), ("\t", " "), ("", " ")):
                    changed = text.replace("[Service]", f"[Service]\n{before}ExecStopPost{after}={prefix}/usr/bin/true")
                    with self.subTest(f"{path.name} {before!r}{after!r}{prefix}"), self.assertRaises(tool.Refused):
                        tool.check_unit(path.name, changed)
                for key in ("ExecCondition", "ExecStartPre", "ExecStart", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost"):
                    changed = text.replace(f"ExecStart={command}", f"{key}={prefix}{command}" if key == "ExecStart" else f"ExecStart={command}\n{key}={prefix}{command}")
                    with self.subTest(f"{path.name} {key}={prefix}"), self.assertRaises(tool.Refused):
                        tool.check_unit(path.name, changed)
            with self.subTest(path.name), self.assertRaisesRegex(tool.Refused, "no Justup unit uses"):
                tool.check_unit(path.name, text.replace("[Service]", "[Service]\nPermissionsStartOnly=yes"))
        backup = (HERE / "justup-backup.service").read_text()
        tool.check_unit("justup-backup.service", backup)
        for change in (("/srv/justup_preview/state /srv/justup_preview/current/runtime/bin/node", "/srv/justup_preview/state /bin/sh"), ("/srv/justup_preview/state /srv", "/run/lock /srv")):
            with self.subTest(change), self.assertRaisesRegex(tool.Refused, "outside the release"):
                tool.check_unit("justup-backup.service", backup.replace(*change))
        with self.assertRaisesRegex(tool.Refused, "Not a Justup unit"):
            tool.check_unit("cloudflared.service", api)

    def test_a_finished_restore_sent_again_keeps_what_was_written_since(self):
        self.with_backup()
        self.assertIsNone(self.ask("status")["lastRestore"])
        self.answer = {"set": SET, "journal": "one"}
        with self.assertRaisesRegex(tool.Refused, "belongs only to a repeated restore"):
            self.ask(f"restore {SET} {SET} never {SET}")
        self.ask(f"restore {SET} {SET} never")
        last = self.ask("status")["lastRestore"]
        ended = last.pop("endedAt")
        self.assertEqual(last, {"set": SET, "journal": "one"})
        live = self.volume / "state/preview.sqlite"
        live.write_bytes(database("new accounts"))
        self.commands.clear()
        for words in (f"restore {SET} {SET} never", f"restore {SET} {SET} never 20200101T000000Z"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, f"already, at {ended}.*send restore {SET} {SET} never {ended}"):
                self.ask(words)
        self.assertEqual((live.read_bytes(), self.commands), (database("new accounts"), []))
        self.ask(f"restore {SET} {SET} never {ended}")
        self.assertEqual(live.read_bytes(), database("prepared"))

    def test_a_restore_that_failed_or_is_still_open_can_be_sent_again(self):
        self.failed_comparison()
        self.assertIsNone(self.ask("status")["lastRestore"])
        self.ask(f"restore {SET} {SET} never")
        self.assertEqual(self.ask("status")["lastRestore"]["set"], SET)

    def test_the_queue_of_requested_companies_takes_exact_words(self):
        self.install()
        self.deploy(0)
        self.answer, one, other = {"items": []}, "a" * 8 + "-1111-1111-1111-" + "b" * 12, "acme-1"
        for words, program in ((("pending", ""), ("pending", "--limit", "20")), (("published 5", ""), ("published", "--limit", "5")),
                               ((f"monitoring-requests {other} {one}", ""), ("monitoring-requests", "--company", other, "--after-request", one)),
                               ((f"record-monitoring {other} {one}", '{"company":"Zürich AG"}'), ("record-monitoring", other, one)),
                               ((f"make-private {other} {one} 3", ""), ("make-private", other, one, "3")),
                               ((f"update {other} 2 in_progress source_validation_pending", ""), ("update", "--company", other, "--revision", "2", "--state", "in_progress", "--reason", "source_validation_pending"))):
            with self.subTest(words[0]):
                self.assertEqual(tool.handle(self.host, [], f"company {words[0]}", io.BytesIO(words[1].encode())), self.answer)
                command = self.commands[-1]
                self.assertEqual(command[-len(program) - 1:], ("scripts/company-requests/setup.mjs", *program))
                self.assertIn("--property=PrivateNetwork=yes", command)
                self.assertEqual(self.stdin, words[1])
        for words in ("", "pending 51", "pending --limit 5", "published acme", "record-monitoring acme", f"record-monitoring --company {one}", "make-private acme acme 0",
                      "update acme 1 state", "update acme 1 done reason; id", "monitoring-requests acme other"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                self.ask(f"company {words}")
        for content in (b"x" * (tool.APPROVAL_LIMIT + 1), b"\xff"):
            with self.assertRaisesRegex(tool.Refused, "Standard input is"):
                tool.handle(self.host, [], f"company record-monitoring {other} {one}", io.BytesIO(content))
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output="", stderr="Company setup could not be read or updated: revision_conflict\n")
        with self.assertRaisesRegex(tool.Refused, "^company make-private failed: revision_conflict$"):
            self.ask(f"company make-private {other} {one} 3")

    def test_a_restore_works_on_copies_and_keeps_what_it_replaces(self):
        self.with_backup()
        (self.volume / ".backups-started").touch()
        self.assertEqual(self.ask("status")["backups"], [SET])
        self.commands.clear()
        self.ready = ("preview.sqlite", "deletion-journal.jsonl")
        result = self.ask(f"restore {SET} {SET} never")
        self.assertEqual(result["billing"], self.billing)
        self.assertEqual(self.seen, sorted([*(f"set/{name}" for name in tool.SET_FILES), "journal/deletion-journal.jsonl", "journal/manifest.json", "journal/manifest.sig"]))
        self.assertEqual(self.state(), {"preview.sqlite": "prepared", "deletion-journal.jsonl": "prepared"})
        self.assertEqual((self.volume / "state/preview.sqlite").stat().st_mode & 0o777, 0o660)
        self.assertEqual((self.volume / "journal/deletion-journal.jsonl").stat().st_mode & 0o777, 0o640)
        aside, = (path for path in (self.volume / "backups").iterdir() if path.name.startswith("replaced-"))
        self.assertEqual({path.name: text_of(path) for path in aside.iterdir()}, {"preview.sqlite": "live", "preview.sqlite-wal": "live log", "deletion-journal.jsonl": "live journal"})
        self.assertEqual(list((self.volume / "restore").iterdir()), [])
        verbs = [command[1] if command[0] == "systemctl" else command[0] for command in self.commands]
        self.assertEqual([verb for verb in verbs if verb not in ("reset-failed", "is-active", "openssl", "ip")], ["disable", "stop", "systemd-run", "systemd-run", "restart", "enable", "start"])
        self.assertEqual(set(self.commands[verbs.index("stop")][2:]), {*tool.SERVICES, *tool.INGEST, tool.ACCEPTED_DROPS, *tool.BACKUP})
        self.assertIn(("systemctl", "start", tool.BACKUP[0]), self.commands)
        program, billing = (command for command in self.commands if command[0] == "systemd-run")
        self.assertEqual((program[-5:-2], program[-1]), (("deploy/host/operator.mjs", "restore", SET), "never"))
        self.assertRegex(program[-2], "^[a-f0-9]{64}$")
        for value in ("User=justup-preview-api", "PrivateNetwork=yes", "ProtectSystem=strict", "NoNewPrivileges=yes", "CapabilityBoundingSet=", f"BindPaths={tool.VOLUME}/restore/work:/var/tmp"):
            self.assertIn(f"--property={value}", program)
        self.assertIn("--property=User=justup-preview-runner", billing)
        self.assertEqual([entry for entry in self.outcomes() if entry[0].startswith("restore ") and entry[0].endswith("never")], [(f"restore {SET} {SET} never", "started"), (f"restore {SET} {SET} never", "done")])
        self.assertEqual((self.volume / "audit.log").stat().st_mode & 0o777, 0o600)

    def test_a_restore_states_when_plus_opened_before_anything_stops(self):
        self.with_backup()
        shutil.copytree(self.volume / "backups" / SET, self.volume / "restore/set")
        before, key, opened = self.state(), "a" * 64, "2025-12-15T08:00:00Z"
        for word in ("", " 2027-01-15", " 2027-02-30T08:00:00Z", " 2027-01-15T08:00:60Z", " 2027-01-15T24:00:00Z", " 1970-01-01T00:00:00Z", " 2026-01-02T00:00:00Z", " 2027-01-15T08:00:00+01:00", " Never", f" {SET}"):
            with self.subTest(word):
                with self.assertRaisesRegex(tool.Refused, "State when Plus opened.*nothing was done"):
                    self.ask(f"restore {SET} {SET}{word}")
                with self.assertRaisesRegex(tool.Refused, "State when Plus opened.*nothing was done"):
                    tool.handle(self.host, ["restore-opened", key, *word.split()], "", None)
                with self.assertRaisesRegex(tool.Refused, "State when Plus opened.*nothing was done"):
                    tool.handle(self.host, ["restore-opened", key, *self.extracted, *word.split()], "", None)
        self.assertEqual((self.state(), self.commands), (before, []))
        self.assertFalse(self.ask("status")["restoreUnfinished"])
        self.answer = {"set": SET, "journal": "live", "plusOpening": {"backup": None, "stated": opened}}
        self.assertEqual(self.ask(f"restore {SET} {SET} {opened}")["plusOpening"], self.answer["plusOpening"])
        self.assertEqual(next(command for command in self.commands if command[0] == "systemd-run")[-1], opened)
        self.assertIn(f"plusOpening {self.answer['plusOpening']}", next(outcome for request, outcome in self.outcomes() if outcome.startswith("database replaced")))
        self.commands.clear()
        tool.handle(self.host, ["restore-opened", key, opened], "", None)
        self.assertEqual(next(command for command in self.commands if command[0] == "systemd-run")[-3:], ("opened", key, opened))
        # On a new host, restore-opened takes the extracted release and build ID before the opening date.
        self.setUp()
        self.lost_host()
        self.commands.clear()
        self.answer = {"set": SET, "journal": "copy", "plusOpening": {"backup": None, "stated": opened}}
        self.assertEqual(tool.handle(self.host, ["restore-opened", key, *self.extracted, opened], "", None)["plusOpening"], self.answer["plusOpening"])
        self.assertEqual([command for command in self.commands if command[0] == "systemd-run"][-1][-3:], ("opened", key, opened))

    def test_the_size_of_a_database_is_never_guessed(self):
        self.with_backup()
        file = self.volume / "backups" / SET / "preview.sqlite.gz"
        size = lambda: tool.unpacked_size(io.BytesIO(file.read_bytes()), file.stat().st_size)
        self.assertEqual(size(), 4096)
        # The end of the file is the same for one page and for one page and 4 GiB.
        file.write_bytes(packed(2**20 + 1))
        self.assertEqual(size(), 4 * 1024**3 + 4096)
        self.free = 4 * 1024**3
        with self.assertRaisesRegex(tool.Refused, "free"):
            self.ask(f"restore {SET} {SET} never")
        for content in (packed(2), gzip.compress(b"copied"), b"copied", b""):
            file.write_bytes(content)
            with self.subTest(content[:8]), self.assertRaisesRegex(tool.Refused, "cannot be told; nothing was stopped"):
                self.ask(f"restore {SET} {SET} never")
        self.assertNotIn("stop", [command[1] for command in self.commands])

    def test_a_refused_restore_starts_the_old_database_again(self):
        self.with_backup()
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"event":"operator","status":"failed","error":"journal_missing"}\n')
        before = self.state()
        with self.assertRaisesRegex(tool.Refused, "journal_missing"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.started(), [tool.SERVICES])
        self.assertEqual(self.outcomes()[-1][1], "refused: restore failed: journal_missing")

    def test_an_interrupted_restore_stops_its_unit_before_starting_again(self):
        self.with_backup()
        self.answer = tool.Interrupted(15)
        with self.assertRaises(tool.Interrupted):
            self.ask(f"restore {SET} {SET} never")
        after = self.commands[[command[0] for command in self.commands].index("systemd-run") + 1:]
        self.assertEqual(after[0], ("systemctl", "stop", tool.OPERATOR))
        self.assertIn(("systemctl", "restart", *tool.SERVICES), after)

    def test_an_error_at_any_step_of_the_swap_moves_everything_back(self):
        for step in range(1, 14):
            with self.subTest(step):
                self.setUp()
                self.with_backup()
                self.ready = ("preview.sqlite", "deletion-journal.jsonl")
                before, remaining = self.state(), [step]

                def failing(call):
                    def attempt(*args, **options):
                        remaining[0] -= 1
                        if remaining[0] == 0:
                            raise OSError(5, "synthetic")
                        return call(*args, **options)
                    return attempt

                swap = self.host.swap_database
                def swapping(*args):
                    with mock.patch.object(tool.os, "link", failing(os.link)), mock.patch.object(tool.os, "replace", failing(os.replace)), mock.patch.object(self.host, "sync", failing(self.host.sync)):
                        swap(*args)

                self.host.swap_database = swapping
                try:
                    self.ask(f"restore {SET} {SET} never")
                    break
                except OSError:
                    self.assertEqual(self.state(), before)
                    self.assertEqual([path.name for path in (self.volume / "backups").iterdir() if path.name.startswith("replaced-")], [])
        self.assertGreater(step, 5)

    def test_a_link_in_place_of_the_prepared_directory_is_not_followed(self):
        self.with_backup()
        run, foreign = self.host._run, self.root / "foreign"
        foreign.mkdir()
        (foreign / "preview.sqlite").write_bytes(database("foreign"))
        (foreign / "preview.sqlite").chmod(0o600)

        def linking(*command, **options):
            answer = run(*command, **options)
            if "restore" in command:
                ready = self.volume / "restore/work/ready"
                shutil.rmtree(ready)
                ready.symlink_to(foreign)
            return answer

        self.host._run = linking
        before = self.state()
        with self.assertRaisesRegex(tool.Refused, "did not prepare a directory"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.state(), (foreign / "preview.sqlite").stat().st_mode & 0o777, text_of(foreign / "preview.sqlite")), (before, 0o600, "foreign"))
        self.assertFalse(self.ask("status")["restoreUnfinished"])

    def test_the_beginning_of_the_journal_is_read_only_from_a_file(self):
        self.with_backup()
        journal = self.volume / "journal/deletion-journal.jsonl"
        journal.write_text('{"since":1767225600000}\n{"at":1}\n')
        self.assertEqual(self.host.journal_began(), ", at 2026-01-01 00:00 UTC")
        elsewhere = self.root / "elsewhere"
        journal.rename(elsewhere)
        journal.symlink_to(elsewhere)
        self.assertEqual(self.host.journal_began(), "")
        journal.unlink()
        os.mkfifo(journal)
        self.assertEqual(self.host.journal_began(), "", "A pipe without a writer holds nobody")

    def test_a_signal_during_the_swap_leaves_the_restored_database_closed(self):
        def stop(number, frame):
            raise tool.Interrupted(number)

        self.addCleanup(signal.signal, signal.SIGTERM, signal.signal(signal.SIGTERM, stop))
        for pending in (False, True):
            with self.subTest(pending=pending):
                self.setUp()
                self.failed_comparison() if pending else self.with_backup()
                synced = self.host.sync

                def signalled(path):
                    if path.name == "state":
                        os.kill(os.getpid(), signal.SIGTERM)
                    synced(path)

                self.host.sync = signalled
                with self.assertRaises(tool.Interrupted):
                    self.ask(f"restore {SET} {SET} never")
                self.host.sync = synced
                self.assertEqual((self.state()["preview.sqlite"], self.started(), self.ask("status")["restoreUnfinished"]), ("prepared", [], True))
                self.assertFalse([command for command in self.commands if command[1] == "enable"])
                self.assertTrue(self.outcomes()[-2][1].startswith("database replaced: "))
                self.assertEqual(self.ask("check-billing"), self.billing)
                self.assertEqual((self.started()[-1], self.ask("status")["restoreUnfinished"]), (tool.SERVICES, False))
                self.assertEqual(self.ask("status")["lastRestore"]["set"], SET)

    def test_a_restore_is_the_way_out_of_a_database_that_no_release_runs_on(self):
        for index, unfinished in ((0, False), (1, False), (1, True)):
            with self.subTest(index=index, unfinished=unfinished):
                self.setUp()
                self.with_backup()
                proven = self.host.link("current")
                broken = lambda: self.state()["preview.sqlite"] == "broken"
                works = self.host.version
                self.host.version = lambda slot: self.fail() if broken() else works(slot)
                (self.volume / "state/preview.sqlite").write_bytes(database("broken"))
                if unfinished:
                    self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
                    with self.assertRaisesRegex(tool.Refused, "set_damaged. The old database is in place, but Justup did not become healthy.*Restore a backup"):
                        self.ask(f"restore {SET} {SET} never")
                    self.answer = {"event": "restore", "status": "succeeded"}
                    self.deploy(index)
                    with self.assertRaisesRegex(tool.Refused, "Neither the release"):
                        self.ask("check-billing")
                else:
                    with self.assertRaisesRegex(tool.Refused, "Neither the release"):
                        self.deploy(index)
                self.assertTrue(self.host.activating())
                self.ask(f"restore {SET} {SET} never")
                status = self.ask("status")
                self.assertEqual((self.state()["preview.sqlite"], status["current"]["slot"], status["activating"], status["restoreUnfinished"], self.started()[-1]),
                                 ("prepared", proven.name, False, False, tool.SERVICES))

    def test_a_restore_after_an_activation_that_was_cut_off_proves_its_release(self):
        self.with_backup()
        proven = self.host.link("current")
        self.deploy(1)
        deployed = self.host.link("current")
        # The host lost its power while the second release was starting.
        self.host.set_activating(True)
        self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.host.link("current"), self.host.link("previous"), self.host.activating()), (deployed, proven, False))
        self.host.set_activating(True)
        self.broken = {RELEASES[1][1]}
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.ask(f"restore {SET} {SET} never {self.host.last_restore()['endedAt']}")
        self.assertEqual((self.host.link("current"), self.ask("status")["restoreUnfinished"]), (proven, False))

    def test_no_release_that_a_restore_needs_makes_room_for_another(self):
        self.failed_comparison()
        proven = self.host.link("current")
        self.deploy(1)
        self.host.free = lambda path: 20 * 1000**3 if path == self.root else 0
        with self.assertRaisesRegex(tool.Refused, "too little free space"):
            self.deploy(1)
        self.assertEqual(self.host.link("previous"), proven)

    def test_nothing_starts_without_a_database(self):
        self.with_backup()
        self.host.application = lambda *words, **options: (self.volume / "state/preview.sqlite").unlink()
        with self.assertRaisesRegex(tool.Refused, "present database is refused too.*database_journal_left.*Justup is stopped"):
            self.ask(f"restore {SET} {SET} never")
        self.assertFalse(self.started())
        # When stopping failed too, the answer does not claim that Justup is stopped.
        self.setUp()
        self.with_backup()
        systemctl = self.host.systemctl
        def failing(verb, *units, **options):
            if verb == "stop" and tool.SERVICES[0] in units:
                (self.volume / "state/preview.sqlite").unlink()
                raise subprocess.TimeoutExpired(("systemctl",), 180)
            return systemctl(verb, *units, **options)
        self.host.systemctl = failing
        with self.assertRaises(tool.Refused) as raised:
            self.ask(f"restore {SET} {SET} never")
        self.assertRegex(str(raised.exception), "present database is refused too.*database_journal_left.*Restore another backup")
        self.assertNotIn("Justup is stopped", str(raised.exception))
        self.assertFalse(self.started())

    def not_live(self):
        """Every state of the file that is not a live database of the releases, with its word."""
        path = self.volume / "state/preview.sqlite"
        def link():
            (self.volume / "elsewhere").write_bytes(database())
            path.symlink_to(self.volume / "elsewhere")
        writing = lambda content: lambda: path.write_bytes(content)
        for cause, make in (("missing", lambda: None), ("empty", writing(b"")), ("unreadable", writing(b"x" * 200)), ("unreadable", writing(database()[:99])), ("unreadable", link),
                            ("other_release", writing(database(schema=41, mark=0))), ("not_live", writing(database(mark=0)))):
            path.unlink(missing_ok=True)
            make()
            yield f"database_{cause}"
        path.unlink()

    def test_no_release_replaces_another_on_a_database_that_is_not_live(self):
        self.install()
        self.deploy(0)
        self.deploy(1)
        links = (self.host.link("current"), self.host.link("previous"))
        self.commands.clear()
        for cause in self.not_live():
            for request in (lambda: self.deploy(0), self.back, lambda: self.ask("check-billing"), lambda: self.host.start_old_database(tool.Refused("The restore did nothing"))):
                with self.subTest(cause), self.assertRaisesRegex(tool.Refused, rf"\({cause}\)"):
                    request()
            self.assertEqual(self.ask("status")["database"], cause)
        self.assertEqual((self.host.link("current"), self.host.link("previous")), links)
        self.assertEqual([command for command in self.commands if command[0] == "systemctl" and command[1] != "is-active"], [])
        (self.volume / "state/preview.sqlite").write_bytes(database())
        self.assertEqual(self.deploy(0)["database"], "live")

    def test_a_release_with_another_schema_is_compared_with_the_file(self):
        self.install()
        self.deploy(0)
        before = self.host.link("current")
        with self.assertRaisesRegex(tool.Refused, "database_other_release.*Send a release with that schema"):
            self.deploy_kind("raised")
        self.assertEqual((self.host.link("current"), len(self.slots())), (before, 1))
        # The file decides, not the release before.
        (self.volume / "state/preview.sqlite").write_bytes(database(schema=43))
        self.deploy_kind("raised")
        with self.assertRaisesRegex(tool.Refused, "database_other_release"):
            self.back()
        # The number is part of the build ID.
        manifest = json.loads((self.host.link("current") / "release.json").read_text())
        for value in (42, "43", True, None):
            with self.subTest(value), self.assertRaisesRegex(tool.Refused, "does not match"):
                tool.read_manifest(json.dumps({**manifest, "schemaVersion": value}).encode(), manifest["buildId"])

    def test_a_deleted_database_that_is_still_open_is_not_thrown_away_at_once(self):
        self.with_backup()
        (self.volume / "state/preview.sqlite").unlink()
        self.commands.clear()
        with self.assertRaisesRegex(tool.Refused, "Do not stop or restart anything.*send this request again"):
            self.ask(f"restore {SET} {SET} never")
        self.assertFalse([command for command in self.commands if command[:2] in (("systemctl", "stop"), ("systemctl", "disable"))])
        self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.volume / "state/preview.sqlite").read_bytes(), database("prepared"))
        # The next loss is told again.
        (self.volume / "state/preview.sqlite").unlink()
        with self.assertRaisesRegex(tool.Refused, "send this request again"):
            self.ask(f"restore {SET} {SET} never")

    def test_a_proven_deletion_is_recorded_only_while_nothing_runs(self):
        self.with_backup()
        record = lambda account="acc_1": tool.handle(self.host, ["record-deletion", account], "", None)
        self.commands.clear()
        with self.assertRaisesRegex(tool.Refused, "Stop Justup first; nothing was recorded"):
            record()
        # A one-shot unit is `activating` while it works, and a pattern finds only the instances that are loaded.
        drop = "justup-ingest-accept-drop@305.service"
        for unit, state in (*((unit, "active") for unit in tool.SERVICES[:2]), *((unit, "activating") for unit in (tool.INGEST[1], drop, tool.BACKUP[1])), (drop, "deactivating")):
            self.unit_states = {**dict.fromkeys((*tool.SERVICES[:2], tool.INGEST[1], tool.BACKUP[1]), "inactive"), unit: state}
            with self.subTest(unit), self.assertRaisesRegex(tool.Refused, f"{re.escape(tool.ACCEPTED_DROPS if unit == drop else unit)} runs"):
                record()
        with mock.patch.object(self.host, "systemctl", side_effect=subprocess.CalledProcessError(1, ("systemctl",), output="")):
            with self.assertRaisesRegex(tool.Refused, "does not say whether"):
                record()
        self.assertFalse([command for command in self.commands if command[0] == "systemd-run"])
        self.unit_states[drop], self.answer = "failed", {"event": "record_deletion", "deletionsToRepeat": 3}
        self.assertEqual(record(), self.answer)
        self.assertEqual(self.commands[-1][-3:], ("deploy/host/operator.mjs", "record-deletion", "acc_1"))
        self.assertIn(f"--property=ReadWritePaths={tool.VOLUME}/state {tool.VOLUME}/journal", self.commands[-1])
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"unknown_account"}')
        with self.assertRaisesRegex(tool.Refused, "record-deletion failed: unknown_account"):
            record()
        for account in ("", "--help", "a b"):
            with self.subTest(account), self.assertRaisesRegex(tool.Refused, "Usage"):
                record(account)

    def test_withdraw_and_take_over_deletions_refuse_running_units_and_links(self):
        self.with_backup()
        restore_dir = self.volume / "restore"
        restore_dir.mkdir(exist_ok=True)
        begun = restore_dir / "begun-20260101T000000Z.jsonl"
        begun.write_text('{"journal":"j1","since":1}\n')
        withdraw = lambda account="acc_1": tool.handle(self.host, ["withdraw-deletion", account], "", None)
        take_over = lambda: tool.handle(self.host, ["take-over-deletions"], "", None)
        self.commands.clear()
        drop = "justup-ingest-accept-drop@305.service"
        for name, call in (("withdraw", withdraw), ("take_over", take_over)):
            for unit in (tool.INGEST[1], drop, tool.BACKUP[1]):
                self.unit_states = {**dict.fromkeys((*tool.SERVICES[:2], tool.INGEST[1], tool.BACKUP[1]), "inactive"), unit: "activating"}
                with self.subTest(name=name, unit=unit), self.assertRaisesRegex(tool.Refused, f"{re.escape(tool.ACCEPTED_DROPS if unit == drop else unit)} runs"):
                    call()
        self.assertFalse([command for command in self.commands if command[0] == "systemd-run"])

        # With everything stopped, withdraw-deletion runs in the sandbox and validates its argument.
        self.unit_states = {**dict.fromkeys((*tool.SERVICES[:2], tool.INGEST[1], tool.BACKUP[1], drop), "inactive")}
        self.answer = {"event": "withdraw_deletion", "deletionsToRepeat": 1}
        self.assertEqual(withdraw(), self.answer)
        self.assertEqual(self.commands[-1][-3:], ("deploy/host/operator.mjs", "withdraw-deletion", "acc_1"))
        self.assertIn(f"--property=ReadWritePaths={tool.VOLUME}/state {tool.VOLUME}/journal", self.commands[-1])
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"recorded_by_justup"}')
        with self.assertRaisesRegex(tool.Refused, "withdraw-deletion failed: recorded_by_justup"):
            withdraw()
        for account in ("", "--help", "a b"):
            with self.subTest(account=account), self.assertRaisesRegex(tool.Refused, "Usage"):
                withdraw(account)

        # take-over-deletions refuses a symlink and a hard link (second name) under begun-….
        self.commands.clear()
        secret = self.volume / "secret.jsonl"
        secret.write_text('{"journal":"j0","since":1}\n')
        symlink = restore_dir / "begun-20260101T000100Z.jsonl"
        symlink.symlink_to(secret)
        with self.assertRaisesRegex(tool.Refused, "begun-20260101T000100Z.jsonl cannot be read"):
            take_over()
        symlink.unlink()
        hardlink = restore_dir / "begun-20260101T000200Z.jsonl"
        os.link(secret, hardlink)
        with self.assertRaisesRegex(tool.Refused, "is not a regular file with one name"):
            take_over()
        hardlink.unlink()
        self.assertFalse([command for command in self.commands if command[0] == "systemd-run"])
        self.assertFalse((restore_dir / "work").exists())

        # With regular single-link begun-*.jsonl files, they are copied into restore/work and cleaned up afterwards.
        seen = []
        run_cmd = self.host._run

        def inspect_work(*command, **options):
            if command[0] == "systemd-run":
                seen.append(sorted(path.name for path in (restore_dir / "work").iterdir()))
            return run_cmd(*command, **options)

        self.answer = {"event": "take_over_deletions", "added": 1, "deletionsToRepeat": 1, "unreadableLines": {}}
        with mock.patch.object(self.host, "_run", inspect_work):
            self.assertEqual(take_over(), self.answer)
        self.assertEqual(seen, [["begun-20260101T000000Z.jsonl"]])
        self.assertEqual(self.commands[-1][-2:], ("deploy/host/operator.mjs", "take-over-deletions"))
        self.assertIn(f"--property=BindPaths={tool.VOLUME}/restore/work:/var/tmp", self.commands[-1])
        self.assertFalse((restore_dir / "work").exists())

    def test_the_rollback_journal_of_a_lost_database_never_meets_the_restored_one(self):
        self.with_backup()
        live = self.volume / "state/preview.sqlite"
        # Of a transaction that was cut off after SQLite had begun to write into the file.
        journal = Path(os.environ["JUSTUP_TEST_JOURNAL"]).read_bytes()
        self.assertTrue(journal.startswith(bytes.fromhex("d9d505f920a163d7")))
        beside = Path(f"{live}-journal")
        beside.write_bytes(journal)
        swap = os.replace

        def fail(source, target, **options):
            if Path(target) == live and options:
                raise OSError("cut off")
            swap(source, target, **options)

        with mock.patch.object(tool.os, "replace", fail), self.assertRaises(OSError):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual(beside.read_bytes(), journal)
        self.ask(f"restore {SET} {SET} never")
        self.assertFalse(beside.exists())
        aside, = (self.volume / "backups").glob("replaced-*")
        self.assertEqual((aside / beside.name).read_bytes(), journal)

    def test_a_refusal_about_the_journal_of_this_host_names_the_way_on(self):
        self.with_backup()
        (self.volume / "journal/deletion-journal.jsonl").write_text('{"journal":"one","since":1767225600000}\n')
        for code, message in (("live_journal_damaged", "is damaged.*When the journal is lost everywhere"), ("live_journal_does_not_cover_set", "older than the backup"),
                              ("live_journal_of_another_database", "another database.*began, at 2026-01-01 00:00 UTC.*the owner decides")):
            self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output=json.dumps({"error": code}))
            with self.subTest(code), self.assertRaisesRegex(tool.Refused, f"^restore failed: {code}. .*{message}"):
                self.ask(f"restore {SET} {SET} never")

    def test_the_files_that_the_programs_would_refuse_are_named(self):
        path = self.root / "preview.sqlite"
        path.write_bytes(database().replace(b"\2\2", b"\1\1", 1))
        self.assertEqual(tool.database_refusal(path, 42), "")
        (self.root / "preview.sqlite-wal").write_text("of another database")
        self.assertEqual(tool.database_refusal(path, 42), "database_has_old_wal")
        path.write_bytes(database())
        self.assertEqual(tool.database_refusal(path, 42), "")
        self.install()
        self.deploy(0)
        self.host.account = lambda name: (os.getuid() + 1, os.getgid())
        self.assertEqual(self.host.status()["database"], "database_unreadable")

    def test_root_creates_the_first_database_once(self):
        self.creates = False
        self.install()
        create = lambda: tool.handle(self.host, ["create-database", *self.extracted], "", None)
        with self.assertRaisesRegex(tool.Refused, "database_missing.*create-database"):
            self.deploy(0)
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output="", stderr='a private name\n{"event":"database_refused","error":"database_exists"}\n')
        with self.assertRaisesRegex(tool.Refused, "^No database was created: database_exists$"):
            create()
        self.answer, self.prepared = None, database(mark=0)
        with self.assertRaisesRegex(tool.Refused, "new database is refused.*database_not_live"):
            create()
        paths = [self.volume / name for name in ("state/preview.sqlite", "journal/deletion-journal.jsonl")]
        for path in paths:
            path.unlink()
        self.prepared = database()
        self.commands.clear()
        self.assertEqual(create(), {"database": "created"})
        program, = (command for command in self.commands if command[0] == "systemd-run")
        for value in ("User=justup-preview-api", "PrivateNetwork=yes", "ReadWritePaths=/srv/justup_preview/state /srv/justup_preview/journal"):
            self.assertIn(f"--property={value}", program)
        self.assertRegex(program[-3], "^/srv/justup_preview/releases/[^/]+/runtime/bin/node$")
        self.assertEqual((self.slots(), self.started()), ([], []))
        for path in paths:
            path.unlink()
        for path in (*paths, self.volume / "state/preview.sqlite-wal", self.volume / "state/preview.sqlite-shm"):
            path.write_text("there")
            cause = "database_journal_left.*do not remove the journal" if path.name == tool.JOURNAL else "database_exists"
            with self.subTest(path.name), self.assertRaisesRegex(tool.Refused, cause):
                create()
            self.assertEqual(path.read_text(), "there")
            path.unlink()
        create()
        self.deploy(0)
        # A database that was lost later comes back with a restore.
        paths[0].unlink()
        self.assertEqual(self.ask("status")["database"], "database_journal_left")
        with self.assertRaisesRegex(tool.Refused, "database_journal_left.*do not create a database and do not remove the journal"):
            self.deploy(1)
        with self.assertRaisesRegex(tool.Refused, "comes back with a restore"):
            create()

    def test_a_changed_release_runs_nothing_as_a_service_user(self):
        self.creates = False
        self.install()
        path = Path(self.extracted[0]) / "app/server/main.mjs"
        path.write_text(path.read_text().replace("release", "RELEASE"))
        self.commands.clear()
        for words in (("create-database",), ("restore-opened", "a" * 64)):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "differs from its manifest: app/server/main.mjs"):
                tool.handle(self.host, [*words, *self.extracted, *(() if words[0] == "create-database" else ("never",))], "", None)
        self.assertEqual(([command for command in self.commands if command[0] == "systemd-run"], self.slots()), ([], []))

    def lost_host(self):
        """A new host with an opened backup of the lost one, before any deployment."""
        self.creates = False
        self.install()
        self.stripe, self.ready = "unknown", ("preview.sqlite", "deletion-journal.jsonl")
        for directory, names in {"set": tuple(tool.SET_FILES), "journal": ("manifest.json", "manifest.sig", "deletion-journal.jsonl")}.items():
            (self.volume / "restore" / directory).mkdir(parents=True, exist_ok=True)
            for name in names:
                (self.volume / "restore" / directory / name).write_bytes(packed() if name.endswith(".gz") else b"copied")
        self.commands.clear()
        return lambda *release: tool.handle(self.host, ["restore-opened", "a" * 64, *release, "never"], "", None)

    def test_a_lost_host_comes_back_without_opening_an_empty_site(self):
        for sells in (True, False):
            with self.subTest(sells=sells):
                self.setUp()
                restore = self.lost_host()
                with self.assertRaisesRegex(tool.Refused, "give restore-opened the extracted release"):
                    restore()
                result = restore(*self.extracted)
                self.assertRegex(result["next"], "Deploy this release.*or skip-billing if nobody ever paid")
                self.assertEqual((self.state(), self.slots(), self.started()), ({"preview.sqlite": "prepared", "deletion-journal.jsonl": "prepared"}, [], []))
                self.assertEqual(self.ask("status")["restoreUnfinished"], True)
                with self.assertRaisesRegex(tool.Refused, "There is no release"):
                    self.ask("check-billing")
                # A second installation does not let a restart of the host start anything.
                extracted = self.extracted
                self.commands.clear()
                self.install()
                self.assertFalse([command for command in self.commands if command[1] == "enable" and tool.SERVICES[0] in command])
                with self.assertRaisesRegex(tool.Refused, "not new"):
                    tool.handle(self.host, ["create-database", *extracted], "", None)
                self.commands.clear()
                self.deploy(0) if sells else self.deploy_kind("withoutPlus", config=NOT_SELLING)
                self.assertEqual((self.started(), self.ask("status")["database"]), ([], "live"))
                self.billing = {"restoredBilling": "checked" if sells else "skipped"}
                self.ask("check-billing" if sells else "skip-billing")
                status = self.ask("status")
                self.assertEqual((status["current"]["buildId"], status["previous"], status["activating"], status["restoreUnfinished"]), (RELEASES[0][1] if sells else BUILDS["withoutPlus"][1], None, False, False))
                self.assertIn(tool.SERVICES, self.started())
                with self.assertRaisesRegex(tool.Refused, "leave out the extracted one"):
                    restore(*extracted)

    def test_a_backup_with_customers_needs_the_key_on_a_new_host_too(self):
        restore = self.lost_host()
        self.stripe = "found"
        self.assertIn("so the configuration needs the key", restore(*self.extracted)["next"])
        self.deploy_kind("withoutPlus", config=NOT_SELLING)
        with self.assertRaisesRegex(tool.Refused, "people may have paid"):
            self.ask("skip-billing")
        self.assertEqual(self.started(), [])

    def test_a_restore_that_fails_on_a_new_host_leaves_it_new(self):
        restore = self.lost_host()
        works, application = self.answer, self.host.application
        self.host.application = lambda *words, **options: {"stripe": "unknown"} if words[0] == "find-stripe" else application(*words, **options)
        for self.answer, self.prepared, message in ((subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}'), database("prepared"), "set_damaged"),
                                                    (works, database("prepared", mark=0), "prepared database is refused.*database_not_live")):
            with self.subTest(message), self.assertRaisesRegex(tool.Refused, message):
                restore(*self.extracted)
            self.assertEqual((self.ask("status")["restoreUnfinished"], self.state(), self.slots(), self.started()), (False, {}, [], []))
            self.assertTrue((self.volume / "restore/set").is_dir())
        self.prepared = database("prepared")
        restore(*self.extracted)

    def test_a_release_that_does_not_start_on_a_restored_host_is_followed_by_a_deployment(self):
        self.lost_host()(*self.extracted)
        self.deploy(0)
        self.broken.add(RELEASES[0][1])
        with self.assertRaisesRegex(tool.Refused, "there is none to return to"):
            self.ask("check-billing")
        self.assertEqual((self.host.link("current"), self.ask("status")["restoreUnfinished"]), (None, False))
        # The comparison is recorded in the database.
        self.assertEqual(self.deploy(1)["current"]["buildId"], RELEASES[1][1])

    def test_a_restored_site_stays_stopped_until_stripe_was_compared(self):
        self.answer = {"status": "succeeded", "set": SET, "journal": "copy", "journalCopiedAt": "2026-01-01T01:20:00.000Z", "journalLastEntryAt": None}
        said = self.failed_comparison()
        self.assertIn("the key is wrong or lacks a right", said)
        self.assertNotIn("cus_secret", said)
        self.assertEqual(self.state()["preview.sqlite"], "prepared")
        self.assertIn((f"restore {SET}", f"database replaced: set {SET}, journal copy, journalCopiedAt 2026-01-01T01:20:00.000Z, journalLastEntryAt None, plusOpening None"), self.outcomes())
        self.assertTrue(self.ask("status")["restoreUnfinished"])
        # Nothing else starts it: not a new installation of the units, an ingest, or another restore that is refused.
        self.install()
        for words in ("accept-drop 10 5", "clear-halt gemini provider_auth"):
            with self.assertRaisesRegex(tool.Refused, "A restore has not ended"):
                self.ask(words)
        for words in ("start-ingest", "start-backups restored"):
            with self.assertRaisesRegex(tool.Refused, "A restore has not ended"):
                tool.handle(self.host, words.split(), "", None)
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
        with self.assertRaisesRegex(tool.Refused, "^restore failed: set_damaged$"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual([names for names in self.started() if names != (tool.MOUNT,)], [])
        self.assertFalse([command for command in self.commands if command[1] == "enable" and tool.SERVICES[0] in command])
        self.assertEqual(self.ask("check-billing"), self.billing)
        self.assertIn(("systemctl", "enable", *tool.SERVICES), self.commands)
        self.assertEqual(self.started()[-1], tool.SERVICES)
        self.assertFalse(self.ask("status")["restoreUnfinished"])

    def test_a_deployment_can_bring_the_key_that_the_comparison_needs(self):
        self.failed_comparison()
        proven = self.host.link("current")
        with mock.patch("sys.stderr", new_callable=io.StringIO) as note:
            for index in (1, 1):
                status = self.deploy(index)
        self.assertIn("nothing was started", note.getvalue())
        self.assertEqual((status["previous"]["slot"], status["restoreUnfinished"], self.started()), (proven.name, True, []))
        deployed = self.host.link("current")
        self.ask("check-billing")
        self.assertEqual((self.host.link("current"), self.host.link("previous"), self.host.activating()), (deployed, proven, False))
        self.assertIn(tool.SERVICES, self.started())
        self.assertEqual(self.commands[-1][1], "start")

    def test_a_release_that_was_only_switched_to_still_has_to_prove_itself(self):
        self.failed_comparison()
        proven = self.host.link("current")
        self.deploy(1)
        self.broken = {RELEASES[1][1]}
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.ask("check-billing")
        self.assertEqual((self.host.link("current"), self.ask("status")["restoreUnfinished"]), (proven, False))
        # A rollback before the comparison only switches too.
        self.setUp()
        self.failed_comparison()
        proven = self.host.link("current")
        self.deploy(1)
        self.back()
        self.assertEqual((self.host.link("current"), self.host.link("previous"), self.started()), (proven, None, []))
        self.ask("check-billing")
        self.assertIn(tool.SERVICES, self.started())

    def test_a_host_without_sales_opens_by_itself_when_nobody_can_have_paid(self):
        self.with_backup(sells=False)
        self.billing = {"restoredBilling": "skipped"}
        self.assertEqual(self.ask(f"restore {SET} {SET} never")["billing"], self.billing)
        looked, restored, skipped = (command for command in self.commands if command[0] == "systemd-run")
        self.assertEqual((looked[-3:-1], skipped[-2:]), (("find-stripe", SET), ("server/restored-billing.mjs", "--skip")))
        self.assertEqual([command[1] for command in self.commands[:self.commands.index(looked)] if command[1] in ("disable", "stop")], [])
        for value in ("User=justup-preview-api", "PrivateNetwork=yes", f"Environment=JUSTUP_DB_PATH={tool.VOLUME}/state/preview.sqlite JUSTUP_SHARED_STATE=true"):
            self.assertIn(f"--property={value}", skipped)
        self.assertEqual((self.started()[-1], self.ask("status")["restoreUnfinished"]), (tool.SERVICES, False))
        with self.assertRaisesRegex(tool.Refused, "No restored database waits"):
            self.ask("skip-billing")

    def test_a_host_without_a_key_is_not_restored_over_customers(self):
        self.with_backup(sells=False)
        self.stripe = "found"
        with self.assertRaisesRegex(tool.Refused, "nothing was stopped"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.state()["preview.sqlite"], self.ask("status")["restoreUnfinished"]), ("live", False))
        self.assertFalse([command for command in self.commands if command[1] in ("disable", "stop")])

    def test_an_operator_says_that_nobody_paid_when_nothing_shows_it(self):
        self.with_backup(sells=False)
        self.stripe = "unknown"
        restore = lambda: self.ask(f"restore {SET} {SET} never")
        with self.assertRaisesRegex(tool.Refused, "If nobody ever paid, send skip-billing"):
            restore()
        # Now the present database is the restored one, and shows nothing about who paid since.
        self.stripe = "none"
        with self.assertRaisesRegex(tool.Refused, "If nobody ever paid, send skip-billing"):
            restore()
        self.billing = self.failure("stripe_key_missing")
        with self.assertRaisesRegex(tool.Refused, "If nobody ever paid, send skip-billing"):
            self.ask("check-billing")
        self.billing = {"restoredBilling": "skipped"}
        self.customers = "found"
        with self.assertRaisesRegex(tool.Refused, "has customers of Stripe"):
            self.ask("skip-billing")
        self.assertEqual(self.started(), [])
        self.customers = "none"
        self.ask("skip-billing")
        self.assertIn(tool.SERVICES, self.started())

    def test_a_site_that_sold_is_never_opened_without_the_comparison(self):
        self.failed_comparison()
        with self.assertRaisesRegex(tool.Refused, "send check-billing"):
            self.ask("skip-billing")
        # Neither a configuration without the key nor another restore changes that.
        self.deploy_kind("withoutPlus", config=NOT_SELLING)
        with self.assertRaisesRegex(tool.Refused, "had a Stripe key when it was restored"):
            self.ask("skip-billing")
        with self.assertRaisesRegex(tool.Refused, "people may have paid.*Deploy a configuration with the key"):
            self.ask(f"restore {SET} {SET} never")
        with self.assertRaisesRegex(tool.Refused, "had a Stripe key when it was restored"):
            self.ask("skip-billing")
        self.billing = self.failure("stripe_key_missing")
        with self.assertRaises(tool.Refused) as refused:
            self.ask("check-billing")
        self.assertNotIn("skip-billing", str(refused.exception))
        self.assertEqual(self.started(), [])
        self.billing = {"restoredBilling": "checked"}
        self.deploy(1)
        self.ask("check-billing")
        self.assertIn(tool.SERVICES, self.started())

    def test_a_release_without_the_key_over_one_that_sold_does_not_open_the_site_uncompared(self):
        for stripe, message in (("unknown", "had a Stripe key when it was restored"), ("none", "No restored database waits")):
            with self.subTest(stripe):
                self.setUp()
                self.with_backup()
                self.deploy_kind("withoutPlus", config=NOT_SELLING)
                self.stripe, self.billing = stripe, self.failure("stripe_key_missing") if stripe == "unknown" else {"restoredBilling": "skipped"}
                if stripe == "unknown":
                    with self.assertRaisesRegex(tool.Refused, "people may have paid while it had one, so Justup stays stopped"):
                        self.ask(f"restore {SET} {SET} never")
                else:
                    # The database can be read and has no customers, so nobody paid.
                    self.ask(f"restore {SET} {SET} never")
                with self.assertRaisesRegex(tool.Refused, message):
                    self.ask("skip-billing")

    def test_a_restore_without_customers_that_was_cut_off_ends_by_the_same_request(self):
        self.with_backup(sells=False)
        self.billing = subprocess.CalledProcessError(1, ("systemd-run",), output="")
        with self.assertRaisesRegex(tool.Refused, "could not be recorded"):
            self.ask(f"restore {SET} {SET} never")
        self.billing = {"restoredBilling": "skipped"}
        self.assertEqual(self.ask("check-billing"), self.billing)
        self.assertEqual(self.commands[[command[0] for command in self.commands].index("systemd-run")][-3], "find-stripe")
        self.assertFalse(self.ask("status")["restoreUnfinished"])

    def test_a_comparison_without_an_open_restore_says_so(self):
        self.with_backup()
        with mock.patch("sys.stderr", new_callable=io.StringIO) as note:
            self.assertEqual(self.ask("check-billing"), self.billing)
        self.assertIn("no restore is open", note.getvalue())
        self.billing = self.failure("not_restored")
        with self.assertRaisesRegex(tool.Refused, "never restored; nothing was done"):
            self.ask("check-billing")
        self.billing = self.failure("stripe_unavailable")
        with self.assertRaisesRegex(tool.Refused, "nothing was stopped"):
            self.ask("check-billing")
        self.assertEqual(self.started(), [])

    def test_a_service_that_does_not_stop_ends_the_restore_and_everything_runs_again(self):
        self.with_backup()
        systemctl = self.host.systemctl
        def failing(verb, *units, **options):
            if verb == "stop" and tool.SERVICES[0] in units:
                raise subprocess.TimeoutExpired(("systemctl",), 180)
            return systemctl(verb, *units, **options)
        self.host.systemctl = failing
        with self.assertRaisesRegex(tool.Refused, "stopped: systemctl stop took too long$"):
            self.ask(f"restore {SET} {SET} never")
        self.assertIn(("systemctl", "enable", *tool.SERVICES), self.commands)
        self.assertEqual((self.started(), self.ask("status")["restoreUnfinished"]), ([tool.SERVICES], False))

    def cut_off(self, words, prepare):
        """Send a request from a process that is killed where `prepare` says, so that nothing after that place runs."""
        child = os.fork()
        if not child:
            try:
                prepare(lambda: os.kill(os.getpid(), signal.SIGKILL))
                tool.handle(self.host, *((words.split(), "") if words.startswith("restore-opened") else ([], words)), None)
            finally:
                os._exit(0)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), -signal.SIGKILL)
        self.host = self.make_host()

    def cut_at_replace(self, name):
        """Killed when the file `name` would be put in place."""
        def prepare(kill):
            replace = os.replace
            tool.os.replace = lambda source, target, **options: kill() if Path(target).name == name and options else replace(source, target, **options)
        return prepare

    def cut_after_swap(self, kill):
        synced = self.host.sync
        self.host.sync = lambda path: kill() if path.name == "state" else synced(path)

    def cut_while_copying(self, kill):
        copied = self.host.copy_backup
        self.host.copy_backup = lambda *args: (copied(*args), kill())

    def test_a_restore_that_was_refused_says_why_also_when_the_services_do_not_answer(self):
        self.with_backup()
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
        application, systemctl = self.host.application, self.host.systemctl
        self.host.application = lambda *words, **options: {"stripe": "none"} if words[0] == "find-stripe" else application(*words, **options)
        for verbs, said in ((("restart",), "It is stopped"), (("restart", "disable"), "systemctl disable failed. As root")):
            calls = []

            def failing(verb, *units, **options):
                calls.append(verb)
                # Only the stop after the failed start, not the one before the restore.
                if verb == "restart":
                    raise subprocess.TimeoutExpired(("systemctl",), 180)
                if verb in verbs and "restart" in calls:
                    raise subprocess.CalledProcessError(1, ("systemctl",))
                return systemctl(verb, *units, **options)

            self.host.systemctl = failing
            with self.assertRaisesRegex(tool.Refused, f"set_damaged. The old database is in place, but Justup did not become healthy.*{said}"):
                self.ask(f"restore {SET} {SET} never")
            self.assertEqual(calls[-1], "stop", "Also when disabling failed")
            self.host.systemctl = systemctl
            self.ask("check-billing")

    def test_the_mark_of_a_restore_goes_after_the_enabled_services_are_on_disk(self):
        self.failed_comparison()
        steps, systemctl, sync, mark = [], self.host.systemctl, self.host.sync, self.volume / tool.RESTORING
        self.host.systemctl = lambda verb, *units, **options: (steps.append(verb), systemctl(verb, *units, **options))[1]
        self.host.sync = lambda path: (steps.append((path, mark.exists())), sync(path))
        with mock.patch.object(tool.os, "sync", lambda: steps.append(("all", mark.exists()))):
            self.ask("check-billing")
        self.assertLess(steps.index("enable"), steps.index(("all", True)))
        self.assertEqual(steps[-1], (self.volume, False))

    def test_a_restore_that_a_power_loss_cut_off_is_finished_by_request(self):
        self.with_backup()
        shutil.copytree(self.volume / "backups" / SET, self.volume / "restore/set")
        self.cut_off(f"restore-opened {'a' * 64} never", self.cut_at_replace("preview.sqlite"))
        self.assertTrue((self.volume / "restore/work/set").is_dir())
        self.assertTrue(self.ask("status")["restoreUnfinished"])
        self.assertEqual(self.state()["preview.sqlite"], "live")
        # The old database is in place and was never restored, so there is nothing to compare.
        self.billing = self.failure("not_restored")
        self.assertEqual(self.ask("check-billing"), {"restoredBilling": "not_restored"})
        self.assertIn(("systemctl", "enable", *tool.SERVICES), self.commands)
        status = self.ask("status")
        self.assertEqual((self.started(), status["restoreUnfinished"], status["lastRestore"]), ([tool.SERVICES], False, None))
        # The opened backup is still needed: it was not restored.
        self.assertEqual([path.name for path in (self.volume / "restore").iterdir()], ["set"])

    def test_a_restore_that_was_cut_off_while_copying_changes_no_other_request(self):
        self.with_backup()
        self.cut_off(f"restore {SET} {SET} never", self.cut_while_copying)
        self.commands.clear()
        self.assertTrue((self.volume / "restore/work/set").is_dir())
        self.assertTrue(self.ask("status")["restoreUnfinished"])
        build = self.ask("status")["current"]["buildId"]
        self.assertEqual((self.ask(f"open {build}")["open"], self.ask("close")["open"]), (True, False))
        self.assertNotIn("disable", [command[1] for command in self.commands if command[0] == "systemctl"])
        self.assertTrue(self.ask("status")["restoreUnfinished"])
        self.commands.clear()
        self.assertEqual(self.ask("check-billing"), {"restoredBilling": "not_restored"})
        self.assertEqual((self.started(), self.ask("status")["restoreUnfinished"], self.ask("status")["lastRestore"]), ([], False, None))
        self.assertEqual(list((self.volume / "restore").iterdir()), [])
        self.assertEqual(self.deploy(1)["current"]["buildId"], RELEASES[1][1])
        self.assertEqual((self.back()["current"]["buildId"], self.ask("status")["activating"]), (build, False))

    def test_an_end_of_a_restore_that_fails_before_the_start_stops_everything_again(self):
        for name in ("write", "rmtree"):
            with self.subTest(name):
                self.setUp()
                self.with_backup()
                self.cut_off(f"restore {SET} {SET} never", self.cut_after_swap)
                self.commands.clear()
                write, rmtree = self.host.write, shutil.rmtree

                def failing(path, *args, **options):
                    if Path(path).name == tool.RESTORED:
                        raise OSError(28, "No space left on device")
                    return write(path, *args, **options)

                def refusing(path, *args, **options):
                    raise OSError(5, "Input/output error")

                with mock.patch.object(self.host, "write", failing) if name == "write" else mock.patch.object(tool.shutil, "rmtree", refusing):
                    with self.assertRaises(OSError):
                        self.ask("check-billing")
                self.assertEqual([command[1] for command in self.commands if command[0] == "systemctl" and command[1] in ("disable", "stop", "restart")], ["disable", "stop"])
                self.assertTrue(self.ask("status")["restoreUnfinished"])
                self.ask("check-billing")
                self.assertEqual((self.started()[-1], self.ask("status")["restoreUnfinished"]), (tool.SERVICES, False))

    def test_a_restore_that_was_cut_off_while_it_copied_has_stopped_nothing(self):
        def cut():
            self.setUp()
            self.with_backup()
            self.cut_off(f"restore {SET} {SET} never", self.cut_while_copying)
            self.assertTrue((self.volume / "restore/work/set").is_dir())
            self.assertTrue(self.ask("status")["restoreUnfinished"])
            self.commands.clear()

        cut()
        with self.assertRaisesRegex(tool.Refused, "No restored database waits"):
            self.ask("skip-billing")
        self.assertEqual(self.ask("check-billing"), {"restoredBilling": "not_restored"})
        # Nothing was compared, and no service was started again under its readers.
        self.assertEqual(self.commands, [command for command in self.commands if command[1] == "is-active"])
        self.assertEqual((self.ask("status")["restoreUnfinished"], list((self.volume / "restore").iterdir())), (False, []))
        # A deployment and a rollback activate their release as always and delete the copies. Another restore begins as the first one.
        for request in (lambda: self.deploy(1), self.back):
            cut()
            if request == self.back:
                shutil.copytree(self.volume / "restore/work", self.root / "copies")
                mark = (self.volume / tool.RESTORING).read_bytes()
                self.deploy(1)
                shutil.copytree(self.root / "copies", self.volume / "restore/work")
                (self.volume / tool.RESTORING).write_bytes(mark)
                self.commands.clear()
            request()
            self.assertTrue(self.started())
            self.assertEqual((self.ask("status")["restoreUnfinished"], list((self.volume / "restore").iterdir())), (False, []))
        cut()
        self.ask(f"restore {SET} {SET} never")
        status = self.ask("status")
        self.assertEqual((status["restoreUnfinished"], status["lastRestore"]["set"], list((self.volume / "restore").iterdir())), (False, SET, []))
        cut()
        self.free = 0
        with self.assertRaisesRegex(tool.Refused, "nothing was stopped"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.ask("status")["restoreUnfinished"], self.started(), list((self.volume / "restore").iterdir())), (False, [], []))

    def test_a_swap_that_was_cut_off_before_the_new_database_gives_the_old_one_its_log_back(self):
        # Also after a second restore that was cut off at another place, whose own directory has no log.
        for log, again in (("-wal", False), ("-journal", False), ("-wal", True)):
            with self.subTest(log=log, again=again):
                self.setUp()
                self.with_backup()
                state = self.volume / "state"
                (state / "preview.sqlite-wal").rename(state / f"preview.sqlite{log}")
                self.cut_off(f"restore {SET} {SET} never", self.cut_at_replace("preview.sqlite"))
                self.assertEqual([path.name for path in state.iterdir()], ["preview.sqlite"])
                if again:
                    self.cut_off(f"restore {SET} {SET} never", self.cut_while_copying)
                self.billing = self.failure("not_restored")
                seen = []
                systemctl = self.host.systemctl
                self.host.systemctl = lambda verb, *units, **options: (seen.append(dict(self.state())) if verb in ("start", "restart") else None, systemctl(verb, *units, **options))[1]
                self.ask("check-billing")
                self.assertEqual((seen[0]["preview.sqlite"], seen[0][f"preview.sqlite{log}"]), ("live", "live log"))
                self.assertEqual([path for path in (self.volume / "backups").glob("replaced-*/preview.sqlite-*")], [])

    def test_an_old_database_whose_log_cannot_go_back_is_not_started(self):
        for placed, lasting in ((False, False), (False, True), (True, False), (True, True)):
            with self.subTest(placed=placed, lasting=lasting):
                self.setUp()
                self.with_backup()
                replace, broken, synced = os.replace, [True], self.host.sync

                def failing(source, target, **options):
                    # The new database cannot be placed or kept, and then the log cannot be put back.
                    name = Path(target).name
                    if not placed and name == "preview.sqlite" and "backups" not in str(source) or name == "preview.sqlite-wal" and broken[0]:
                        broken[0] = lasting or name != "preview.sqlite-wal"
                        raise OSError(5, "Input/output error")
                    return replace(source, target, **options)

                def syncing(path):
                    if placed and path.name == "state" and self.state()["preview.sqlite"] == "prepared":
                        raise OSError(5, "Input/output error")
                    synced(path)

                with mock.patch.object(tool.os, "replace", failing), mock.patch.object(self.host, "sync", syncing), self.assertRaises((OSError, tool.Refused)) as raised:
                    self.ask(f"restore {SET} {SET} never")
                if lasting:
                    self.assertRegex(str(raised.exception), "log of the old database is still beside the backups.*send check-billing")
                    self.assertEqual((self.started(), self.ask("status")["restoreUnfinished"]), ([], True))
                    self.billing = self.failure("not_restored")
                    self.ask("check-billing")
                self.assertEqual((self.state()["preview.sqlite"], self.state()["preview.sqlite-wal"], self.started()[-1]), ("live", "live log", tool.SERVICES))

    def test_a_restored_database_that_stayed_after_a_failed_undo_is_not_started_before_billing(self):
        self.with_backup()
        replace, synced = os.replace, self.host.sync

        def failing(source, target, **options):
            if Path(target).name == "preview.sqlite" and "backups" in str(source):
                raise OSError(5, "Input/output error")
            return replace(source, target, **options)

        def syncing(path):
            if path.name == "state" and self.state()["preview.sqlite"] == "prepared":
                raise OSError(5, "Input/output error")
            synced(path)

        self.commands.clear()
        with mock.patch.object(tool.os, "replace", failing), mock.patch.object(self.host, "sync", syncing), self.assertRaises(tool.Refused) as raised:
            self.ask(f"restore {SET} {SET} never")
        message = str(raised.exception)
        self.assertRegex(message, r"The restored database is in place\. Justup is stopped; send check-billing")
        self.assertNotIn("old database is in place", message)
        self.assertEqual(self.started(), [])
        self.assertFalse([command for command in self.commands if command[:2] == ("systemctl", "enable")])
        self.assertEqual((self.ask("status")["restoreUnfinished"], self.state()["preview.sqlite"]), (True, "prepared"))
        self.assertNotIn("preview.sqlite-wal", self.state())
        self.assertTrue(list((self.volume / "backups").glob("replaced-*/preview.sqlite-wal")))
        # check-billing compares with Stripe before starting services.
        self.commands.clear()
        self.ask("check-billing")
        billing_at = next(index for index, command in enumerate(self.commands) if "server/restored-billing.mjs" in command)
        start_at = next(index for index, command in enumerate(self.commands) if command[:2] in (("systemctl", "start"), ("systemctl", "restart")))
        self.assertLess(billing_at, start_at)
        self.assertEqual((self.ask("status")["restoreUnfinished"], self.started()[-1]), (False, tool.SERVICES))

    def test_a_deletion_is_recorded_with_the_log_and_an_entry_that_names_no_directory_is_skipped(self):
        self.with_backup()
        self.cut_off(f"restore {SET} {SET} never", self.cut_at_replace("preview.sqlite"))
        mark = self.volume / tool.RESTORING
        noted = json.loads(mark.read_text())
        noted["restored"].insert(0, {"set": SET, "journal": None, "opened": False, "file": 1})
        mark.write_text(json.dumps(noted))
        self.unit_states, seen = {}, []
        self.host.application = lambda *words, **options: (seen.append(self.state()), {})[1]
        tool.handle(self.host, ["record-deletion", "acc_1"], "", None)
        self.assertEqual(seen[0]["preview.sqlite-wal"], "live log")

    def test_a_log_whose_two_names_are_both_left_is_given_back_once(self):
        self.with_backup()
        def cut_at_removal(kill):
            unlink = Path.unlink
            tool.Path.unlink = lambda path, **options: kill() if path.name == "preview.sqlite-wal" else unlink(path, **options)
        self.cut_off(f"restore {SET} {SET} never", cut_at_removal)
        self.billing, self.version_error = self.failure("not_restored"), ConnectionRefusedError()
        with self.assertRaisesRegex(tool.Refused, "did not become healthy"):
            self.ask("check-billing")
        # The old database ran, and closed its log.
        (self.volume / "state/preview.sqlite-wal").unlink()
        self.version_error = None
        self.ask("check-billing")
        self.assertNotIn("preview.sqlite-wal", self.state())

    def test_a_new_host_gets_a_database_after_a_restore_that_put_nothing_in_place(self):
        self.creates = False
        self.install()
        self.host.write(self.volume / tool.RESTORING, b'{"proven": "", "billing": "none"}', 0o600)
        (self.volume / "restore/work").mkdir(parents=True)
        self.assertEqual(tool.handle(self.host, ["create-database", *self.extracted], "", None), {"database": "created"})
        self.assertEqual((self.host.restoring(), (self.volume / "restore/work").exists()), (False, False))

    def test_a_restore_after_one_that_put_nothing_in_place_is_a_first_one(self):
        self.with_backup()
        self.cut_off(f"restore {SET} {SET} never", self.cut_while_copying)
        self.answer = subprocess.CalledProcessError(1, ("systemd-run",), output='{"error":"set_damaged"}')
        application = self.host.application
        self.host.application = lambda *words, **options: {"stripe": "none"} if words[0] == "find-stripe" else application(*words, **options)
        with self.assertRaisesRegex(tool.Refused, "set_damaged"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.state()["preview.sqlite"], self.started()[-1], self.ask("status")["restoreUnfinished"]), ("live", tool.SERVICES, False))

    def test_a_restore_that_was_cut_off_after_the_swap_is_known_and_leaves_no_copy(self):
        for opened in (False, True):
            with self.subTest(opened=opened):
                self.setUp()
                self.with_backup()
                if opened:
                    for source, target in ((SET, "set"), ("journal", "journal")):
                        shutil.copytree(self.volume / "backups" / source, self.volume / "restore" / target)
                self.answer = {"set": SET, "journal": "one"}
                self.cut_off(f"restore-opened {'a' * 64} never" if opened else f"restore {SET} {SET} never", self.cut_after_swap)
                self.compared = False
                self.assertEqual((self.state()["preview.sqlite"], self.ask("status")["lastRestore"]), ("prepared", None))
                self.assertTrue((self.volume / "restore/work/set").is_dir())
                self.ask("check-billing")
                status = self.ask("status")
                self.assertEqual((status["restoreUnfinished"], status["lastRestore"]["set"]), (False, SET))
                self.assertEqual(list((self.volume / "restore").iterdir()), [])
                with self.assertRaisesRegex(tool.Refused, "already, at"):
                    self.ask(f"restore {SET} {SET} never")

    def test_a_second_restore_that_was_cut_off_does_not_count_as_the_first(self):
        self.answer = {"set": SET, "journal": "one"}
        self.failed_comparison()
        self.answer = {"set": "20260101T000000Z", "journal": "two"}
        self.cut_off(f"restore {SET} {SET} never", self.cut_at_replace("preview.sqlite"))
        self.compared = False
        self.ask("check-billing")
        self.assertEqual(self.ask("status")["lastRestore"]["journal"], "one")

    def test_a_swap_that_is_cut_off_has_put_the_journal_in_place_first(self):
        self.ready = ("preview.sqlite", "deletion-journal.jsonl")
        self.with_backup()
        self.cut_off(f"restore {SET} {SET} never", self.cut_at_replace("preview.sqlite"))
        # The API refuses this pair. It would open the reverse, and deletions would come back.
        self.assertEqual({name: self.state()[name] for name in self.ready}, {"preview.sqlite": "live", "deletion-journal.jsonl": "prepared"})

    def test_a_restore_that_is_refused_early_leaves_no_mark(self):
        self.with_backup()
        self.free = 0
        with self.assertRaisesRegex(tool.Refused, "nothing was stopped"):
            self.ask(f"restore {SET} {SET} never")
        self.assertEqual((self.ask("status")["restoreUnfinished"], self.started()), (False, []))
        self.assertEqual(list((self.volume / "restore").iterdir()), [])

    def test_only_root_can_hold_the_lock(self):
        path = self.root / "lock"
        path.touch(0o644)
        path.chmod(0o644)
        for _ in range(2):
            with tool.open_lock(str(path)) as lock:
                self.assertEqual(stat.S_IMODE(os.fstat(lock.fileno()).st_mode), 0o600)
            path.unlink(missing_ok=True)

    def test_check_billing_can_repeat_an_end_that_was_cut_off(self):
        self.failed_comparison()
        proven = self.host.link("current")
        self.deploy(1)
        self.version_error = ConnectionRefusedError()
        with self.assertRaisesRegex(tool.Refused, "Neither the release"):
            self.ask("check-billing")
        status = self.ask("status")
        self.assertEqual((status["activating"], status["restoreUnfinished"]), (True, True))
        self.version_error = None
        self.ask("check-billing")
        status = self.ask("status")
        self.assertEqual((status["current"]["slot"], status["previous"], status["activating"], status["restoreUnfinished"]), (proven.name, None, False, False))

    def test_a_restore_is_refused_before_anything_stops(self):
        self.with_backup()
        manifest = self.volume / "backups" / SET / "manifest.json"
        def replace_with_link():
            manifest.unlink()
            manifest.symlink_to("/etc/passwd")

        for words, message, change in (
                (f"restore {SET} 20260102T002000Z", "names differ", None), ("restore 20260102T002000Z 20260102T002000Z never", "no such backup", None),
                (f"restore {SET}", "Send one of", None), ("restore replaced replaced", "Send one of", None), ("restore upload upload", "Send one of", None),
                (f"restore {SET} {SET} never", "too little free space", lambda: setattr(self, "free", 1000)), (f"restore {SET} {SET} never", "cannot be read", replace_with_link)):
            if change:
                change()
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, message):
                self.ask(words)
            self.free = 20 * 1000**3
        unit = self.root / "etc/systemd/system/justup-preview-api.service"
        unit.write_text(unit.read_text() + "# newer\n")
        with self.assertRaisesRegex(tool.Refused, "deploy first"):
            self.ask(f"restore {SET} {SET} never")
        self.assertFalse([command for command in self.commands if command[1] == "stop"])

    def test_a_restore_asks_for_the_unpacked_database_once(self):
        self.with_backup()
        # Only the start and the end of the file are read, so it can claim a size.
        (self.volume / "backups" / SET / "preview.sqlite.gz").write_bytes(packed(2**19)[:-4] + (2**31).to_bytes(4, "little"))
        self.free = 2**31 + 512 * 1024**2 - 1
        with self.assertRaisesRegex(tool.Refused, "too little free space.*nothing was stopped"):
            self.ask(f"restore {SET} {SET} never")
        self.free += 1
        self.ask(f"restore {SET} {SET} never")
        self.assertEqual(self.state()["preview.sqlite"], "prepared")

    def test_only_root_restores_a_backup_of_another_host(self):
        self.with_backup()
        with self.assertRaisesRegex(tool.Refused, "Send one of"):
            self.ask(f"restore-opened {'a' * 64} never")
        with self.assertRaisesRegex(tool.Refused, "no such backup"):
            tool.handle(self.host, ["restore-opened", "a" * 64, "never"], "", None)
        shutil.copytree(self.volume / "backups" / SET, self.volume / "restore/set")
        tool.handle(self.host, ["restore-opened", "a" * 64, "never"], "", None)
        program = next(command for command in self.commands if command[0] == "systemd-run")
        self.assertEqual(program[-4:], ("restore", "opened", "a" * 64, "never"))
        # The opened files do not wait for the comparison.
        shutil.copytree(self.volume / "backups" / SET, self.volume / "restore/set")
        self.billing = subprocess.CalledProcessError(1, ("systemd-run",), output="cus_secret")
        with self.assertRaisesRegex(tool.Refused, "Stripe failed: internal error"):
            tool.handle(self.host, ["restore-opened", "a" * 64, "never"], "", None)
        self.assertEqual(list((self.volume / "restore").iterdir()), [])
        self.billing = {"restoredBilling": "checked"}
        self.ask("check-billing")
        shutil.copytree(self.volume / "backups" / SET, self.volume / "restore/set")
        tool.handle(self.host, ["restore-opened", "a" * 64, "never"], "", None)
        self.assertEqual(list((self.volume / "restore").iterdir()), [])
        self.assertEqual(self.outcomes()[-1], (f"restore-opened {'a' * 64} never", "done"))

    def test_a_drop_is_accepted_only_after_a_run_refused_for_it(self):
        self.with_backup()
        self.ingest_log = 'plain\n{"event":"ingest","status":"failed","error":"timeout"}\n'
        with self.assertRaisesRegex(tool.Refused, "was not refused"):
            self.ask("accept-drop 1000 700")
        malformed = {"stored": 1000, "received": 700, "malformed": 700, "missing": 0, "redated": 0}
        line = lambda refused: json.dumps({"event": "ingest", "status": "failed", "error": "sweep_incomplete", "found": 700, "refused": refused}) + "\n"
        for refused in (malformed, {**malformed, "missing": "700"}, {**malformed, "missing": True}, {"stored": 1000, "received": 700}):
            self.ingest_log = line(refused)
            with self.assertRaisesRegex(tool.Refused, "no drop to accept"):
                self.ask("accept-drop 1000 700")
        # These are still at the source, and accepting the run would hide them.
        self.ingest_log = line({"stored": 1000, "received": 990, "malformed": 0, "missing": 10, "redated": 400})
        before = len(self.commands)
        with self.assertRaisesRegex(tool.Refused, "400 only have another first observation and 10 are missing"):
            self.ask("accept-drop 1000 990")
        self.assertFalse([command for command in self.commands[before:] if command[:2] == ("systemctl", "start")])
        refused = {"stored": 1000, "received": 700, "malformed": 0, "missing": 300, "redated": 5}
        self.ingest_log = line(refused)
        with self.assertRaisesRegex(tool.Refused, "1000 stored and 700 received"):
            self.ask("accept-drop 1000 650")
        result = self.ask("accept-drop 1000 700")
        self.assertEqual((result["accepted"], result["refused"]), (305, refused))
        self.assertEqual(result["started"], "justup-ingest-accept-drop@305.service")
        self.assertEqual(self.commands[-1], ("systemctl", "start", "--no-block", result["started"]))
        # A run in progress has written lines, and the loss over a day can be the larger one.
        self.ingest_log = line({"stored": 1000, "expected": 1400, "received": 980, "distinct": 980, "malformed": 0, "missing": 30, "redated": 5})
        self.ingest_log += '{"event":"ingest","status":"reading","page":100,"pages":1500}\n'
        self.assertEqual(self.ask("accept-drop 1000 980")["accepted"], 425)
        self.assertEqual(self.commands[-1][-1], "justup-ingest-accept-drop@425.service")
        # Runs that were cut off have closed some already.
        for numbers, accepted in (({}, 320), ({"expected": 1100, "distinct": 700}, 420)):
            self.ingest_log = line({**refused, **numbers, "closedBefore": 15})
            self.assertEqual(self.ask("accept-drop 1000 700")["accepted"], accepted)
        self.ingest_log = line(refused)
        self.ask("accept-drop 1000 700")
        self.assertTrue({f"--unit={tool.INGEST[1]}", f"--unit={tool.ACCEPTED_DROPS}"} <= set(self.commands[-2]))
        self.ingest_log += '{"event":"ingest","status":"succeeded","found":990}\n'
        with self.assertRaisesRegex(tool.Refused, "was not refused"):
            self.ask("accept-drop 1000 700")

    def test_a_halt_is_cleared_by_provider_and_reason(self):
        self.with_backup()
        self.answer = {"event": "clear_halt", "cleared": True}
        self.assertEqual(self.ask("clear-halt gemini provider_auth"), self.answer)
        self.assertEqual(self.commands[-1][-3:], ("clear-halt", "gemini", "provider_auth"))

    def test_logs_name_a_justup_service_and_hide_what_visitors_asked_for(self):
        self.with_backup()
        self.ingest_log = "one\ntwo GET https://site.example.test/api/v1/jobs?q=private more\n"
        self.assertEqual(self.ask("logs ingest 50")["lines"], self.ingest_log.splitlines())
        self.assertEqual(self.commands[-1], ("journalctl", "--namespace=justup", "--unit=justup-ingest.service", f"--unit={tool.ACCEPTED_DROPS}", "--lines=50",
                                             "--output=short-iso", "--no-pager", "--quiet"))
        self.assertEqual(self.ask("logs tunnel"), {"lines": ["one", "two GET https://site.example.test/api/v1/jobs"]})
        for words in ("logs docker", "logs api 5000", "logs api -f", "logs"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                self.ask(words)

    def test_the_operator_hears_of_a_change_before_the_new_release_runs(self):
        self.install()
        self.deploy(0)
        old, commits = self.host.link("current"), [json.loads(tarfile.open(archive).extractfile("release.json").read())["sourceSha"] for archive, _ in RELEASES]
        # The first release of a host has nobody else to report it.
        self.assertEqual(len(self.mails), 1)
        self.assertIn(f"switching from nothing to build {RELEASES[0][1]}", self.mails[0])
        self.mails.clear()
        seen = []
        self.on_mail = lambda command: seen.append((self.host.link("current").name, command))
        self.deploy(1)
        started, ended = self.mails
        self.assertIn(f"switching from build {RELEASES[0][1]} of commit {commits[0]}, signed by owner@justup (origin: main) to build {RELEASES[1][1]} of commit {commits[1]}, signed by owner@justup (origin: main)", started)
        self.assertRegex(ended, rf"^2026-01-01T[0-9:]+Z deploy {RELEASES[1][1]}: done\n$")
        self.assertEqual(seen[0][0], old.name, "The first mail left before the switch")
        # Both use the code and the settings that were there before.
        for _, command in seen:
            self.assertIn(f"/srv/justup_preview/releases/{old.name}/runtime/bin/node", command)
            for value in (f"EnvironmentFile=/srv/justup_preview/releases/{old.name}/config/alert.env", f"WorkingDirectory=/srv/justup_preview/releases/{old.name}/app", "User=justup-alert"):
                self.assertIn(f"--property={value}", command)
            self.assertFalse([word for word in command if "/current" in word or "SupplementaryGroups" in word or "ReadWritePaths" in word])
        self.back()
        self.assertIn(f"to build {RELEASES[0][1]}", self.mails[2])
        self.assertRegex(self.mails[3], r": done\n$")

    def test_after_a_cut_the_last_good_release_reports(self):
        self.install()
        self.deploy(0)
        good, self.on_mail = self.host.link("current").name, lambda command: seen.append(command)
        self.host.set_activating(True)
        self.host.set_link("previous", self.host.link("current"))
        unproven = self.host.releases / "20260101T000000Z-aaaaaaaaaaaa"
        shutil.copytree(self.host.link("current"), unproven)
        self.host.set_link("current", unproven)
        seen = []
        self.back()
        self.assertTrue(seen)
        for command in seen:
            self.assertIn(f"/srv/justup_preview/releases/{good}/runtime/bin/node", command)

    def test_an_unhealthy_release_is_named_in_the_mail(self):
        self.install()
        self.deploy(0)
        self.mails.clear()
        self.broken = {RELEASES[1][1]}
        with self.assertRaises(tool.Refused):
            self.deploy(1)
        self.assertIn("refused: The release did not become healthy; the one before it runs again", self.mails[-1])

    def test_refused_requests_are_mailed_without_their_words_and_leave_mails_for_a_change(self):
        self.install()
        self.deploy(0)
        self.mails.clear()
        for words in ("deploy call +1 555 now", f"deploy {'a' * 64}", "rollback x", *["deploy"] * 20):
            with self.assertRaises(tool.Refused):
                tool.handle(self.host, [], words, request(b"", extra=[("visit example.org", b"")]))
        self.assertEqual(len(self.mails), tool.REFUSAL_MAX_DAILY - 1)
        self.assertIn("a malformed deploy request: refused: ", self.mails[0])
        self.assertIn(f"deploy {'a' * 64}: refused: ", self.mails[1])
        self.assertNotRegex("".join(self.mails), "555|example.org")
        # What is refused later waits for the change, which it cannot push out.
        self.deploy(1)
        self.assertRegex(self.mails[3], r"^20 more lines are only in the audit log\.\n(.*\n)?.*switching from")
        self.assertIn("last mail about changes today", self.mails[4])
        self.back()
        self.assertEqual(len(self.mails), 5)
        self.clock = lambda: datetime.datetime(2026, 1, 2, tzinfo=datetime.timezone.utc)
        self.host.clock = self.clock
        self.deploy(1)
        self.assertRegex(self.mails[5], r"rollback .*switching from[^$]*rollback .*: done\n[^$]*switching from")

    def test_a_mail_that_fails_stops_no_change_and_is_made_up_for(self):
        self.install()
        self.deploy(0)
        self.mails.clear()
        self.mail_failure = subprocess.CalledProcessError(1, ("systemd-run",))
        with mock.patch("sys.stderr", new_callable=io.StringIO) as note:
            self.deploy(1)
        self.assertIn("could not be sent", note.getvalue())
        self.assertEqual(self.outcomes()[-1], ("operator mail", "failed: CalledProcessError"))
        self.mail_failure = None
        self.back()
        self.assertRegex(self.mails[0], rf"deploy {RELEASES[1][1]}: switching from[^$]*deploy {RELEASES[1][1]}: done\n[^$]*rollback .*switching from")

    def test_install_denies_the_addresses_of_the_host_to_every_unit_with_internet_access(self):
        self.install()
        system = self.root / "etc/systemd/system"
        public = {name for name in tool.UNITS if "IPAddressDeny=" in (system / name).read_text() and "IPAddressDeny=any" not in (system / name).read_text()}
        self.assertEqual(public, set(tool.PUBLIC_UNITS))
        for name in public:
            path = system / f"{name}.d" / tool.OWN_ADDRESSES
            self.assertRegex(path.read_text(), r"^# .*\n\[Service\]\nIPAddressDeny=2001:db8::7 203\.0\.113\.7\n$")
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
        self.install()
        with mock.patch("sys.stderr", new_callable=io.StringIO) as note:
            self.deploy(0)
            self.assertEqual(note.getvalue(), "")
            self.addresses["eth0"] = ["203.0.113.8"]
            self.deploy(1)
        self.assertIn("addresses of the host have changed", note.getvalue())
        # The mail left with the present address denied.
        sent = next(command for command in reversed(self.commands) if "deploy/host/alert.mjs" in command)
        self.assertTrue({"--property=IPAddressDeny=localhost", "--property=IPAddressDeny=203.0.113.8"} <= set(sent))
        self.addresses = {"lo": ["127.0.0.1"]}
        self.install()
        self.assertNotIn("IPAddressDeny", (system / f"{tool.SERVICES[2]}.d" / tool.OWN_ADDRESSES).read_text())
        # Without the addresses nothing is installed or deployed.
        for failure in (FileNotFoundError(2, "ip"), subprocess.CalledProcessError(1, ("ip",)), "no JSON", '[{"addr_info": null}]'):
            run, before = self.host._run, (self.host.link("current"), self.slots())
            def broken(command, *rest, **options):
                if command == "ip" and isinstance(failure, str):
                    return failure
                if command == "ip":
                    raise failure
                self.assertNotIn(rest[:1], (("stop",), ("restart",), ("daemon-reload",)))
                return run(command, *rest, **options)
            with mock.patch.object(self.host, "_run", broken):
                for work in (self.install, lambda: self.deploy(0)):
                    with self.subTest(repr(failure)), self.assertRaisesRegex(tool.Refused, "own addresses are unknown.*iproute2"):
                        work()
            self.assertEqual((self.host.link("current"), self.slots()), before)
        # A file that somebody else put there can take limits away.
        (system / f"{tool.SERVICES[2]}.d/override.conf").write_text("[Service]\nIPAddressDeny=\n")
        with self.assertRaisesRegex(tool.Refused, "earlier Justup installation.*justup-preview-tunnel.service.d"):
            self.install()

    @unittest.skipUnless(os.environ.get("JUSTUP_TEST_NODE"), "only the CI machine starts units")
    def test_systemd_takes_every_sandbox_and_the_network_check_passes_for_real(self):
        def real(command, *program):
            place = next((index for index, word in enumerate(command) if index and not word.startswith("--")), len(command))
            return subprocess.run(["sudo", "-n", *command[:place], *(program or command[place:])], capture_output=True, text=True, timeout=60)

        self.with_backup()
        self.deploy(1)
        self.ready = ("preview.sqlite", "deletion-journal.jsonl")
        self.ask(f"restore {SET} {SET} never")
        self.answer = {"cleared": True}
        self.ask("clear-halt gemini restored_database")
        sandboxes = {tuple(word for word in command if word.startswith("--")): command for command in self.commands if command[0] == "systemd-run"}
        self.assertGreater(len(sandboxes), 3)
        settings = self.root / "settings.env"
        settings.write_text("JUSTUP_SYNTHETIC=1\n")
        log = lambda: subprocess.run(["sudo", "-n", "journalctl", "--no-pager", "--lines=20", f"--unit={tool.OPERATOR}"], capture_output=True, text=True).stdout
        for command in sandboxes.values():
            # A unit whose settings file is missing would end with 1, as systemd-run does for a property that systemd does not take. The
            # users and directories of the host are not here either, which ends the unit with a code from 200.
            done = real([f"--property=EnvironmentFile={settings}" if word.startswith("--property=EnvironmentFile=") else word for word in command], "/usr/bin/true")
            with self.subTest(command[-3:]):
                self.assertTrue(done.returncode == 0 or done.returncode >= 200, f"{done.returncode}: {done.stderr}\n{log()}")
        program = self.root / "network-probe.mjs"
        shutil.copy(HERE / "network-probe.mjs", program)
        recorded = self.host._run
        def run(*command, **options):
            if command[0] == "ip":
                return subprocess.run(command, capture_output=True, text=True, check=True).stdout
            if not any(word.endswith("network-probe.mjs") for word in command):
                return recorded(*command, **options)
            done = real([f"--property=User={os.getuid()}" if word.startswith("--property=User=") else word for word in command[:-3]], os.environ["JUSTUP_TEST_NODE"], str(program), command[-1])
            self.assertEqual(done.returncode, 0, done.stderr)
            return done.stdout
        api = urllib.parse.urlsplit(self.host.api)
        with mock.patch.object(self.host, "_run", run), socket.create_server((api.hostname, api.port)):
            results = tool.handle(self.host, ["check-network"], "", None)
        self.assertEqual([name for name, result in results[tool.SERVICES[2]].items() if result == "reached"], ["api"])
        self.assertNotIn("reached", results[tool.SERVICES[0]].values())

    def test_the_network_check_says_what_the_limits_let_through(self):
        self.install()
        self.deploy(0)
        # Addresses that this machine can listen on.
        self.host.own_addresses = lambda: ["127.0.0.1"]
        check = lambda: tool.handle(self.host, ["check-network"], "", None)
        open_to_tunnel = {"api"}
        self.probe = lambda command, targets: {name: "reached" if "--property=User=justup-preview-tunnel" in command and name in open_to_tunnel else "EPERM" for name in targets}
        self.commands.clear()
        self.assertEqual(set(check()), {tool.SERVICES[0], tool.SERVICES[2]})
        api, tunnel = [command for command in self.commands if command[0] == "systemd-run"]
        self.assertIn("--property=SystemCallFilter=~connect sendto sendmsg sendmmsg io_uring_setup io_uring_enter io_uring_register", api)
        for value in ("IPAddressAllow=127.0.87.1/32", "IPAddressAllow=127.0.0.53/32", "IPAddressDeny=localhost", "IPAddressDeny=2001:db8::7", "IPAddressDeny=203.0.113.7"):
            self.assertIn(f"--property={value}", tunnel)
        self.assertTrue(any(word.startswith("--property=InaccessiblePaths=") and "-/run/dbus " in word for word in tunnel))
        for names, message in (({"api", "systemBus"}, "tunnel.service reaches systemBus"), (set(), "tunnel.service does not reach api")):
            open_to_tunnel = names
            with self.assertRaisesRegex(tool.Refused, message):
                check()

    def test_a_release_that_was_not_built_from_main_is_named_in_the_mail(self):
        self.install()
        self.deploy(0)
        with self.assertRaisesRegex(tool.Refused, "unmerged release requires an emergency"):
            self.deploy_kind("unmerged", config=approving("unmerged"))
        self.deploy_kind("unmerged", config=approving("unmerged"), origin="emergency", reason="Urgent outage patch")
        self.assertIn(f"to build {BUILDS['unmerged'][1]} of commit {'1' * 40}, signed by owner@justup (origin: emergency, reason: Urgent outage patch, unmerged)", self.mails[-2])
        # The mark is part of the ID, so it cannot be taken off.
        manifest = json.loads((self.host.link("current") / "release.json").read_text())
        del manifest["unmerged"]
        with self.assertRaisesRegex(tool.Refused, "does not match"):
            tool.read_manifest(json.dumps(manifest).encode(), BUILDS["unmerged"][1])

    def test_a_torn_line_of_the_log_stops_no_mail(self):
        self.install()
        self.deploy(0)
        self.mails.clear()
        with open(self.volume / "audit.log", "ab") as file:
            file.write(b'[]\n"x"\n{"at":1,"request":"deploy","outcome":"done"}\n\xff\n' + bytes(64) + b'{"at":"2026-01-01T')
        self.deploy(1)
        self.assertEqual(len(self.mails), 2)
        for mail in self.mails:
            self.assertIn("5 lines of the audit log cannot be read", mail)
        shown = self.ask("logs audit")["lines"]
        self.assertIn("?" * 64 + '{"at":"2026-01-01T', shown)
        self.assertTrue(all(line and line.isascii() and line.isprintable() for line in shown))
        self.assertRegex(self.mails[0], rf"^2026-01-01T[0-9:]+Z deploy {RELEASES[1][1]}: started\n.*switching from")

    def test_every_request_leaves_a_line(self):
        self.with_backup()
        lines = lambda: [json.loads(line) for line in (self.volume / "audit.log").read_text().splitlines()]
        before, unknown = len(lines()), "restart\nnow " + "x" * 300
        for words in ("logs api", "status", unknown, f"restore {SET} 20260102T002000Z"):
            try:
                self.ask(words)
            except tool.Refused:
                pass
        with self.assertRaises(tool.Refused):
            tool.handle(self.host, ["purge"], "", None)
        added = [(entry["request"], entry["outcome"].split(":")[0]) for entry in lines()[before:]]
        self.assertEqual(added, [("logs api", "done"), ("status", "done"), (unknown[:200], "refused"), (f"restore {SET} 20260102T002000Z", "refused"), ("purge", "refused")])
        # Only the end of a long log is read.
        with open(self.volume / "audit.log", "a", encoding="ascii") as file:
            file.write((json.dumps({"at": "", "request": "x" * 200, "outcome": "done"}) + "\n") * 6000)
        with mock.patch.object(tool, "AUDIT_READ", 10_000):
            self.assertLess(len(self.outcomes()), 50)
        self.assertEqual(len(self.ask("logs audit 999")["lines"]), 999)
        # A status is also there when the volume is not.
        (self.root / "var/lib/justup-preview.disk").unlink()
        self.assertFalse(self.ask("status")["restoreUnfinished"])

    def test_a_request_beside_another_leaves_a_line(self):
        host = mock.Mock()
        with mock.patch.object(tool, "Host", return_value=host), mock.patch.object(tool.os, "geteuid", return_value=0), mock.patch.object(tool.os, "umask"), \
                mock.patch.object(tool.resource, "setrlimit"), mock.patch.object(tool.signal, "signal"), mock.patch.object(tool.fcntl, "flock", side_effect=BlockingIOError), \
                mock.patch.object(tool, "LOCK", str(self.root / "lock")), mock.patch.dict(os.environ, {"SSH_ORIGINAL_COMMAND": "check-billing"}), \
                mock.patch.object(sys, "argv", ["justup-deploy"]), mock.patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(tool.main(), 1)
        host.note.assert_called_once_with("check-billing", "refused: another justup-deploy is running")

    def test_a_remote_request_cannot_install_or_pass_other_commands(self):
        for words in ("", "install /tmp/x " + "a" * 64, "status; id", "deploy", "open", "open ABC", "close now", "rollback", "rollback now", "deploy ABC", "status\n", "logs api\n",
                      "clear-halt gemini provider_auth --help", "clear-halt --db provider_auth", "restore ../state ../state", "accept-drop justup-ingest justup-ingest", "accept-drop -1 5"):
            with self.subTest(words), self.assertRaisesRegex(tool.Refused, "Send one of"):
                tool.handle(self.host, [], words, None)

    def test_signed_deploy_idempotent_redeploy_and_old_rollback(self):
        self.install()
        archive0, build0 = RELEASES[0]
        raw0 = archive0.read_bytes()
        stmt0, sig0 = self.signed(raw0, build0)
        first = tool.handle(self.host, [], f"deploy {build0}", request(raw0, statement=stmt0, signature=sig0))
        self.assertEqual(first["current"]["signer"], "owner@justup")
        self.assertEqual(first["current"]["origin"], "main")
        # Sending the exact same signed statement again is allowed (idempotent retry / key rotation double-deploy).
        again = tool.handle(self.host, [], f"deploy {build0}", request(raw0, statement=stmt0, signature=sig0))
        self.assertEqual(again["current"]["buildId"], build0)
        self.assertEqual(again["previous"]["buildId"], build0)
        # Deploy a second release, then advance clock past 24 hours; rollback still succeeds without 24h age limit.
        first_slot = again["current"]["slot"]
        self.deploy(1)
        self.ticks += 48 * 3600
        rolled = self.ask(f"rollback {first_slot}")
        self.assertEqual(rolled["current"]["slot"], first_slot)
        self.assertEqual(rolled["current"]["signer"], "owner@justup")

    def test_statement_must_come_first_be_bounded_and_verify_against_release_signers(self):
        self.install()
        self.deploy(0)
        self.deploy(1)
        previous = self.host.link("previous")
        archive0, build0 = RELEASES[0]
        raw0 = archive0.read_bytes()
        stmt, sig = self.signed(raw0, build0)
        # Make free space tight so make_room WOULD delete previous if verification did not run first.
        self.free = tool.ROOT_DISK_FLOOR
        cases = [
            ("missing statement", request(raw0), "must come first"),
            ("missing signature", request(raw0, statement=stmt), "must come first"),
            ("statement after config", request(raw0, statement=stmt, signature=sig, statement_first=False), "must come first"),
            ("oversize statement", request(raw0, statement=b" " * (tool.STATEMENT_LIMIT + 1), signature=sig), "Too large: statement.json"),
            ("oversize signature", request(raw0, statement=stmt, signature=b"x" * (tool.SIGNATURE_LIMIT + 1)), "Too large: statement.json.sig"),
            ("tampered statement", request(raw0, statement=stmt.replace(b'"main"', b'"Main"'), signature=sig), "not valid for this statement"),
            ("tampered signature", request(raw0, statement=stmt, signature=sig[:-10] + b"AAAAAAAAAA"), "does not match any allowed signer|not valid"),
            ("wrong namespace", self.signed_request(raw0, build0, namespace="wrong-namespace"), "not valid for this statement"),
            ("rogue key", self.signed_request(raw0, build0, key="rogue"), "does not match any allowed signer"),
        ]
        for label, stream, pattern in cases:
            with self.subTest(label), self.assertRaisesRegex(tool.Refused, pattern):
                tool.handle(self.host, [], f"deploy {build0}", stream)
            self.assertTrue(previous.is_dir(), f"{label} must not free previous before verification")
            self.assertEqual(self.host.link("previous"), previous)
        # Missing release-signers file refuses immediately.
        (self.root / "etc/justup/release-signers").unlink()
        with self.assertRaisesRegex(tool.Refused, "No release signers file"):
            self.deploy(0)

    def test_statement_age_replay_digests_and_schema_are_enforced(self):
        self.install()
        archive0, build0 = RELEASES[0]
        raw0 = archive0.read_bytes()
        archive1, build1 = RELEASES[1]
        raw1 = archive1.read_bytes()
        # Advance clock to day 3 so we can test 24h expiry cleanly.
        self.ticks = 3 * 86400
        now = self.clock()
        expired = f"{(now - datetime.timedelta(hours=24, seconds=10)):%Y-%m-%dT%H:%M:%SZ}"
        future = f"{(now + datetime.timedelta(minutes=6)):%Y-%m-%dT%H:%M:%SZ}"
        with self.assertRaisesRegex(tool.Refused, "more than 24 hours old"):
            tool.handle(self.host, [], f"deploy {build0}", self.signed_request(raw0, build0, signed_at=expired))
        with self.assertRaisesRegex(tool.Refused, "signed in the future"):
            tool.handle(self.host, [], f"deploy {build0}", self.signed_request(raw0, build0, signed_at=future))

        # Malformed statements (signed by a real allowed key) are refused.
        bad_main_reason = build_statement(raw0, build0, origin="main", reason="not allowed", signed_at=f"{self.clock():%Y-%m-%dT%H:%M:%SZ}")
        bad_emergency = build_statement(raw0, build0, origin="emergency", reason=None, signed_at=f"{self.clock():%Y-%m-%dT%H:%M:%SZ}")
        for label, raw_stmt, pattern in (
            ("main with reason", bad_main_reason, "must not carry a reason"),
            ("emergency without reason", bad_emergency, "requires a reason"),
        ):
            with self.subTest(label), self.assertRaisesRegex(tool.Refused, pattern):
                tool.handle(self.host, [], f"deploy {build0}", request(raw0, statement=raw_stmt, signature=ssh_sign(raw_stmt, self.keys["owner"])))

        # Mismatched buildId, commit, archiveSha256, and configSha256 are refused.
        stmt_for_0, sig_for_0 = self.signed(raw0, build0)
        with self.assertRaisesRegex(tool.Refused, "statement does not match the requested build ID"):
            tool.handle(self.host, [], f"deploy {build1}", request(raw1, statement=stmt_for_0, signature=sig_for_0))
        with self.assertRaisesRegex(tool.Refused, "commit does not match the signed statement"):
            tool.handle(self.host, [], f"deploy {build0}", self.signed_request(raw0, build0, commit="9" * 40))
        # Trailing bytes on archive fail archiveSha256 even when inner gzip matches release.json.
        with self.assertRaisesRegex(tool.Refused, "archive does not match the signed statement"):
            stmt_bad_arch, sig_bad_arch = self.signed(raw0, build0)
            tool.handle(self.host, [], f"deploy {build0}", request(raw0 + b"trailing", statement=stmt_bad_arch, signature=sig_bad_arch))
        # Config file changed, missing, or extra compared to signed configSha256.
        with self.assertRaisesRegex(tool.Refused, "configuration does not match the signed statement: changed api.env"):
            stmt_cfg, sig_cfg = self.signed(raw0, build0, config=CONFIG)
            changed_cfg = {**CONFIG, "api.env": CONFIG["api.env"] + b"# tampered\n"}
            tool.handle(self.host, [], f"deploy {build0}", request(raw0, config=changed_cfg, statement=stmt_cfg, signature=sig_cfg))
        with self.assertRaisesRegex(tool.Refused, "configuration does not match the signed statement: missing tunnel.env"):
            stmt_cfg, sig_cfg = self.signed(raw0, build0, config=CONFIG)
            missing_cfg = {k: v for k, v in CONFIG.items() if k != "tunnel.env"}
            tool.handle(self.host, [], f"deploy {build0}", request(raw0, config=missing_cfg, statement=stmt_cfg, signature=sig_cfg))
        with self.assertRaisesRegex(tool.Refused, "configuration does not match the signed statement: unexpected extra.env"):
            stmt_cfg, sig_cfg = self.signed(raw0, build0, config=CONFIG)
            tool.handle(self.host, [], f"deploy {build0}", request(raw0, extra=[("config/extra.env", b"X=1\n")], statement=stmt_cfg, signature=sig_cfg))

        # Replay of strictly older signedAt, and different statement with same signedAt, are refused.
        older_ts = f"{self.clock():%Y-%m-%dT%H:%M:%SZ}"
        older_stream = self.signed_request(raw0, build0, signed_at=older_ts)
        newer_ts = f"{(self.clock() + datetime.timedelta(seconds=5)):%Y-%m-%dT%H:%M:%SZ}"
        self.ticks += 5
        tool.handle(self.host, [], f"deploy {build1}", self.signed_request(raw1, build1, signed_at=newer_ts))
        with self.assertRaisesRegex(tool.Refused, "older than the newest accepted statement"):
            tool.handle(self.host, [], f"deploy {build0}", older_stream)
        with self.assertRaisesRegex(tool.Refused, "not newer than the newest accepted statement"):
            tool.handle(self.host, [], f"deploy {build0}", self.signed_request(raw0, build0, signed_at=newer_ts))

    def test_no_return_allows_auto_rollback_on_failure_and_blocks_manual_rollback_once_healthy(self):
        self.install()
        first = self.deploy(0)["current"]["slot"]
        self.assertIsNone(self.ask("status")["oldestAllowed"])
        # Broken release signed with --no-return (oldestAllowed == signedAt): automatic rollback still works and floor does not move!
        self.broken = {RELEASES[1][1]}
        ts_broken = f"{self.clock():%Y-%m-%dT%H:%M:%SZ}"
        with self.assertRaisesRegex(tool.Refused, "the one before it runs again"):
            self.deploy(1, signed_at=ts_broken, oldest_allowed=ts_broken)
        self.assertEqual(self.host.status()["current"]["slot"], first)
        self.assertIsNone(self.ask("status")["oldestAllowed"])
        # Now the --no-return release becomes healthy; oldestAllowed advances and blocks manual rollback to first!
        self.broken = set()
        ts_healthy = f"{self.clock():%Y-%m-%dT%H:%M:%SZ}"
        status = self.deploy(1, signed_at=ts_healthy, oldest_allowed=ts_healthy)
        self.assertEqual(status["oldestAllowed"], ts_healthy)
        with self.assertRaisesRegex(tool.Refused, f"older than oldestAllowed \\({ts_healthy}\\)"):
            self.ask(f"rollback {first}")

    def test_removing_a_stolen_key_blocks_rollback_to_its_releases(self):
        self.install()
        first = self.deploy(0, key="owner")["current"]["slot"]
        # Remove stolen owner key, leaving only spare@justup.
        self.write_signers(("spare", "spare@justup"))
        self.mails.clear()
        self.deploy(1, key="spare")
        self.assertIn("signed by owner@justup (origin: main)", self.mails[0])
        self.assertIn("signed by spare@justup (origin: main)", self.mails[0])
        with self.assertRaisesRegex(tool.Refused, "does not match any allowed signer"):
            self.ask(f"rollback {first}")

    def test_install_enforces_signed_statement_and_unmerged_rules(self):
        archive, build = RELEASES[0]
        directory = Path(tempfile.mkdtemp(prefix="release-", dir=self.root))
        with tarfile.open(archive) as opened:
            opened.extractall(directory, filter="data")
        stmt_dir = Path(tempfile.mkdtemp(prefix="stmt-", dir=self.root))
        stmt_path = stmt_dir / tool.STATEMENT_FILE
        sig_path = Path(f"{stmt_path}.sig")
        # Missing statement.
        with self.assertRaisesRegex(tool.Refused, "Missing statement.json"):
            tool.handle(self.host, ["install", str(directory), build, str(stmt_path)], "", None)
        # Rogue key / wrong namespace / tampered statement / expired statement.
        stmt, sig = self.signed(archive.read_bytes(), build, key="rogue")
        stmt_path.write_bytes(stmt)
        sig_path.write_bytes(sig)
        with self.assertRaisesRegex(tool.Refused, "does not match any allowed signer"):
            tool.handle(self.host, ["install", str(directory), build, str(stmt_path)], "", None)
        stmt, sig = self.signed(archive.read_bytes(), build, namespace="other")
        stmt_path.write_bytes(stmt)
        sig_path.write_bytes(sig)
        with self.assertRaisesRegex(tool.Refused, "not valid for this statement"):
            tool.handle(self.host, ["install", str(directory), build, str(stmt_path)], "", None)
        self.ticks = 2 * 86400
        old_ts = f"{(self.clock() - datetime.timedelta(hours=25)):%Y-%m-%dT%H:%M:%SZ}"
        stmt, sig = self.signed(archive.read_bytes(), build, signed_at=old_ts)
        stmt_path.write_bytes(stmt)
        sig_path.write_bytes(sig)
        with self.assertRaisesRegex(tool.Refused, "more than 24 hours old"):
            tool.handle(self.host, ["install", str(directory), build, str(stmt_path)], "", None)
        # Unmerged release requires emergency statement on install too.
        unmerged_archive, unmerged_build, _ = BUILDS["unmerged"]
        unmerged_dir = Path(tempfile.mkdtemp(prefix="unmerged-", dir=self.root))
        with tarfile.open(unmerged_archive) as opened:
            opened.extractall(unmerged_dir, filter="data")
        stmt, sig = self.signed(unmerged_archive.read_bytes(), unmerged_build, origin="main")
        stmt_path.write_bytes(stmt)
        sig_path.write_bytes(sig)
        with self.assertRaisesRegex(tool.Refused, "unmerged release requires an emergency"):
            tool.handle(self.host, ["install", str(unmerged_dir), unmerged_build, str(stmt_path)], "", None)
        stmt, sig = self.signed(unmerged_archive.read_bytes(), unmerged_build, origin="emergency", reason="Emergency host install")
        stmt_path.write_bytes(stmt)
        sig_path.write_bytes(sig)
        result = tool.handle(self.host, ["install", str(unmerged_dir), unmerged_build, str(stmt_path)], "", None)
        self.assertEqual((result["signer"], result["origin"]), ("owner@justup", "emergency"))

    def test_same_second_redeploy_collision_does_not_delete_live_slot(self):
        self.install()
        archive0, build0 = RELEASES[0]
        raw0 = archive0.read_bytes()
        frozen = datetime.datetime(2026, 1, 2, 12, 0, 0, tzinfo=datetime.timezone.utc)
        self.host.clock = lambda: frozen
        stmt0, sig0 = self.signed(raw0, build0, signed_at="2026-01-02T12:00:00Z")
        first = tool.handle(self.host, [], f"deploy {build0}", request(raw0, statement=stmt0, signature=sig0))
        live_slot = self.host.link("current")
        self.assertTrue((live_slot / "release.json").is_file())
        with self.assertRaisesRegex(tool.Refused, "FileExistsError"):
            tool.handle(self.host, [], f"deploy {build0}", request(raw0, statement=stmt0, signature=sig0))
        # The existing live release directory must remain completely intact.
        self.assertEqual(self.host.link("current"), live_slot)
        self.assertTrue((live_slot / "release.json").is_file())
        self.assertTrue((live_slot / tool.STATEMENT_FILE).is_file())
        self.assertEqual(first["current"]["slot"], live_slot.name)

    def test_hardening_policy_principal_and_stored_manifest_checks(self):
        self.install()
        first = self.deploy(0)["current"]["slot"]
        second = self.deploy(1)["current"]["slot"]
        # Principal starting with '-' is rejected before calling ssh-keygen -Y verify.
        self.write_signers(("owner", "-bad-principal"))
        self.commands.clear()
        with self.assertRaisesRegex(tool.Refused, "unsupported characters"):
            self.deploy(0)
        self.assertFalse([c for c in self.commands if c[:3] == ("ssh-keygen", "-Y", "verify")])
        self.write_signers(("owner", "owner@justup"))
        # Policy file with newestAcceptedSignedAt set but newestAcceptedStatementSha256 missing fails closed.
        policy_path = self.volume / tool.RELEASE_POLICY
        saved_policy = policy_path.read_bytes()
        policy_path.write_text(json.dumps({"newestAcceptedSignedAt": "2026-01-01T00:00:01Z", "newestAcceptedStatementSha256": None, "oldestAllowed": None}))
        with self.assertRaisesRegex(tool.Refused, "release policy state on the volume cannot be read"):
            self.deploy(0)
        # Dangling symlink in place of policy file fails closed (lexists).
        policy_path.unlink()
        policy_path.symlink_to(self.root / "nonexistent-policy")
        with self.assertRaisesRegex(tool.Refused, "not a regular file|cannot be read"):
            self.deploy(0)
        policy_path.unlink()
        policy_path.write_bytes(saved_policy)
        # Tampered stored release.json is caught by read_manifest during rollback.
        prev_manifest = self.volume / "releases" / first / "release.json"
        data = json.loads(prev_manifest.read_text())
        data["schemaVersion"] = 999
        prev_manifest.write_text(json.dumps(data))
        with self.assertRaisesRegex(tool.Refused, "manifest does not match"):
            self.ask(f"rollback {first}")
        self.assertEqual(self.host.link("current").name, second)


if __name__ == "__main__":
    unittest.main()
