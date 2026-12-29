"""Synthetic exercise. Only the fixture writer uses the writable mount alias."""
from contextlib import closing
from pathlib import Path
from hashlib import sha256
import json
import multiprocessing
from multiprocessing.util import Finalize
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

import online_drill as drill


# Spawn imports this module again. Shorten only the quiet wait in this fixture.
drill.QUIET_SECONDS = 0.1
ROOT = Path("/fixture")
VIEW = Path("/source")
SIGNAL = Path("/tmp/observing")
RESUME = Path("/tmp/resume")


# Record actual entry into the protected operations, even if the worker is
# killed before a backup writes its first output page.
PIN = Path("/tmp/pinned-select")
AUTH_COPY = Path("/tmp/oauth-copy")
if __name__ == "__mp_main__" and os.environ.get("TRACE_DRILL_GRANTS"):
    read_rows = drill.rows
    backup = drill.copy_pages

    def trace_rows(db, query):
        if db.in_transaction and "FROM platform_schema_version" in query:
            PIN.touch()
        return read_rows(db, query)

    def trace_backup(source, target, check):
        if not source.in_transaction:
            AUTH_COPY.touch()
        backup(source, target, check)

    drill.rows = trace_rows
    drill.copy_pages = trace_backup


def observation(db):
    return drill.rows(db, "SELECT id FROM marker ORDER BY id")


def pause():
    SIGNAL.touch()
    while not RESUME.exists():
        time.sleep(0.005)


def await_change(db):
    if db.in_transaction:
        pause()
    return observation(db)


def stalled(db):
    SIGNAL.touch()
    time.sleep(30)


def clock_step(db):
    if db.in_transaction:
        now = time.time()
        time.time = lambda: now + 60
    return observation(db)


def receipt(db):
    deliveries = drill.rows(db, """SELECT o.rowid,o.audit_id,o.client_request_id,o.wb_msg_id,
        o.delivery_status,o.delivered_at,o.thread_mismatches,o.delivery_path,
        a.decision_id,a.retracts_audit_id
        FROM decision_outbox o LEFT JOIN decision_audit a ON a.audit_id=o.audit_id ORDER BY o.rowid""")
    def digest(records):
        return sha256(json.dumps(records, separators=(",", ":")).encode()).hexdigest()

    return {
        "deliverySha256": digest(deliveries),
        "laneSequenceSha256": digest(drill.rows(db, """SELECT lane_id,next_seq
            FROM lane_inbox_seq ORDER BY lane_id COLLATE BINARY""")),
        "auditSequenceSha256": digest(drill.rows(db, """SELECT name,seq FROM sqlite_sequence
            WHERE name IN ('operator_audit_log','capability_write_audit') ORDER BY name""")),
        "lanes": drill.rows(db, """SELECT rowid,id,slug,role,status,owner_agent_id,owner_host,
            owner_env_id,owner_thread_id,owner_harness,project_paths_json,repositories_json
            FROM lane ORDER BY rowid"""),
        "watches": drill.rows(db, """SELECT host_id,thread_id,pr_host,repository,number
            FROM t3_thread_pr WHERE watching=1 ORDER BY host_id,thread_id,pr_host,repository,number"""),
        "generation": drill.scalar(db, "SELECT generation FROM roster_meta WHERE id=1"),
        "latest": drill.rows(db, """SELECT id,created_at FROM lane_checkpoints
            ORDER BY created_at DESC,id DESC LIMIT 1"""),
    }


def observe_receipt(db):
    if db.in_transaction:
        pause()
    return receipt(db)


def delayed_exit(db):
    if not db.in_transaction:
        Finalize(None, time.sleep, args=(2,), exitpriority=1)
    return observation(db)


def lose_parent(source, dest):
    def monitor(phase):
        if SIGNAL.exists():
            os._exit(19)

    drill.copy_for_drill(source / "platform.sqlite", source / "oauth.sqlite",
                         source / "tokens.json", dest, stalled, monitor)


def hold_mid_copy(db):
    if db.in_transaction:
        # Interpose on the first completed page chunk, not before backup_init.
        original = drill.copy_pages

        def stepped(source, target, check):
            def after_chunk():
                if not SIGNAL.exists():
                    pause()
                check()
            original(source, target, after_chunk)
            drill.copy_pages = original

        drill.copy_pages = stepped
    return observation(db)


class OnlineDrill(unittest.TestCase):
    def setUp(self):
        os.umask(0o077)
        SIGNAL.unlink(missing_ok=True)
        RESUME.unlink(missing_ok=True)
        folder = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(folder.cleanup)
        self.live = Path(folder.name)
        self.source = VIEW / self.live.name
        target = tempfile.TemporaryDirectory()
        self.addCleanup(target.cleanup)
        self.dest = Path(target.name)
        shutil.copyfile(ROOT / "seed.sqlite", self.live / "platform.sqlite")
        self.writer = sqlite3.connect(self.live / "platform.sqlite", isolation_level=None, timeout=0)
        self.addCleanup(self.writer.close)
        self.writer.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE marker(id INTEGER PRIMARY KEY);
            INSERT INTO marker VALUES (1);
            CREATE TABLE padding(data BLOB);
            INSERT INTO padding VALUES(zeroblob(2097152));
        """)
        self.auth = sqlite3.connect(self.live / "oauth.sqlite", isolation_level=None, timeout=0)
        self.addCleanup(self.auth.close)
        self.auth.executescript("""
            CREATE TABLE signing_key(id INTEGER PRIMARY KEY,key TEXT NOT NULL);
            CREATE TABLE approval(id INTEGER PRIMARY KEY,hash TEXT,expires INTEGER);
            CREATE TABLE token(hash TEXT PRIMARY KEY,resource TEXT,scope TEXT,expires INTEGER);
        """)
        self.auth.execute("INSERT INTO signing_key VALUES(1,?)", ("x" * 43,))
        self.registry = self.live / "tokens.json"
        self.registry.write_bytes(b"[]")
        self.changed = False

    def run_copy(self, observe=observation, change=None, on_phase=None):
        def monitor(phase):
            if on_phase:
                on_phase(phase)
            if change and not self.changed and SIGNAL.exists():
                change()
                self.changed = True
                RESUME.touch()

        return drill.copy_for_drill(self.source / "platform.sqlite", self.source / "oauth.sqlite",
                                    self.source / self.registry.relative_to(self.live), self.dest, observe, monitor)

    def released(self):
        self.assertEqual(drill.rows(self.writer, "PRAGMA wal_checkpoint(TRUNCATE)"), [(0, 0, 0)])

    def deny_phase(self, denied):
        PIN.unlink(missing_ok=True)
        AUTH_COPY.unlink(missing_ok=True)

        def monitor(phase):
            if phase == denied:
                # Allow a worker which incorrectly skipped the handshake to advance.
                time.sleep(0.1)
                raise RuntimeError("grant denied")

        with patch.dict(os.environ, TRACE_DRILL_GRANTS="1"), self.assertRaisesRegex(RuntimeError, "grant denied"):
            self.run_copy(on_phase=monitor)
        self.assertEqual(PIN.exists(), denied == "oauth")
        self.assertFalse(AUTH_COPY.exists())
        self.released()

    def test_startup_denial(self):
        self.deny_phase("startup")
        self.assertFalse(any(self.dest.iterdir()))

    def test_platform_denial(self):
        self.deny_phase("platform")

    def test_oauth_denial(self):
        self.deny_phase("oauth")

    def test_grants_allow_both_operations(self):
        PIN.unlink(missing_ok=True)
        AUTH_COPY.unlink(missing_ok=True)
        with patch.dict(os.environ, TRACE_DRILL_GRANTS="1"):
            self.run_copy()
        self.assertTrue(PIN.exists() and AUTH_COPY.exists())

    def test_before_and_during_backup(self):
        for observe in (await_change, hold_mid_copy):
            with self.subTest(phase=observe.__name__):
                SIGNAL.unlink(missing_ok=True)
                RESUME.unlink(missing_ok=True)
                self.changed = False
                self.dest = self.dest / "attempt"
                self.dest.mkdir()
                expected = observation(self.writer)
                result = self.run_copy(observe, lambda: self.writer.execute("INSERT INTO marker DEFAULT VALUES"))
                self.assertTrue(result["asOf"].endswith("Z"))
                for clock in ("utcNs", "monotonicNs"):
                    self.assertLessEqual(result["pinStart"][clock], result["pinEnd"][clock])
                self.assertTrue(self.changed)
                self.assertNotEqual(expected, observation(self.writer))
                with closing(sqlite3.connect(self.dest / "platform.sqlite")) as snapshot:
                    self.assertEqual(observation(snapshot), expected)
                self.assertEqual((self.dest / "tokens.json").read_bytes(), self.registry.read_bytes())
                self.assertFalse((self.live / "oauth.sqlite-journal").exists())
        self.released()

    def test_large_snapshot_read_budget(self):
        # Exercise the existing pin deadline with a larger main file. This
        # measures hosted fixture throughput, not live disk or writer pressure.
        for _ in range(150):
            self.writer.execute("INSERT INTO padding VALUES(zeroblob(1048576))")
        self.released()
        self.writer.execute("INSERT INTO marker DEFAULT VALUES")
        times = {}

        def record(phase):
            times.setdefault(phase, time.monotonic())

        self.run_copy(receipt, on_phase=record)
        elapsed = times["released"] - times["platform"]
        size = (self.dest / "platform.sqlite").stat().st_size
        self.assertGreater(size, 150 * 1024 * 1024)
        self.assertLess(elapsed, drill.PIN_SECONDS)
        print(f"Fixture snapshot of {size} bytes released in {elapsed:.3f}s", flush=True)
        self.released()

    def test_schema_62_receipt_survives_concurrent_changes(self):
        expected = receipt(self.writer)
        for key, digest in json.loads((ROOT / "expected.json").read_text()).items():
            self.assertEqual(expected[key], digest, key)
        self.assertEqual(drill.rows(self.writer, """SELECT delivery_status,count(*)
            FROM decision_outbox GROUP BY delivery_status ORDER BY delivery_status"""),
            [("pending", 2), ("pending_retry", 8)])
        self.assertTrue(expected["watches"] and expected["latest"])

        def change():
            self.writer.executescript("""
                UPDATE lane SET role='memory' WHERE role='perception';
                UPDATE t3_thread_pr SET watching=0;
                UPDATE lane_inbox_seq SET next_seq=next_seq+1;
                UPDATE roster_meta SET generation=generation+1;
                INSERT INTO capability_write_audit
                    (occurred_at,capability_id,capability_name,interface,actor,outcome)
                    VALUES ('2026-01-02','CAP-23','checkpoint_add','http','fixture-client','succeeded');
                UPDATE decision_outbox SET delivery_status='pending_retry' WHERE delivery_status='pending';
            """)

        self.run_copy(observe_receipt, change)
        self.assertTrue(self.changed)
        current = receipt(self.writer)
        for key in expected.keys() - {"latest"}:
            self.assertNotEqual(expected[key], current[key], key)
        with closing(sqlite3.connect(self.dest / "platform.sqlite")) as db:
            self.assertEqual(receipt(db), expected)

    def reject_change(self, change):
        with self.assertRaises(RuntimeError):
            self.run_copy(await_change, change)
        self.assertTrue(self.changed)
        self.released()

    def test_oauth_commit_and_reversal(self):
        self.reject_change(lambda: self.auth.executescript("""
            INSERT INTO approval VALUES(1,'fixture',0);
            DELETE FROM approval;
        """))

    def test_active_approval(self):
        self.auth.execute("INSERT INTO approval VALUES(1,'fixture',?)", (time.time_ns() // 1_000_000 + 60000,))
        with self.assertRaises(RuntimeError):
            self.run_copy()

    def test_same_content_replacement(self):
        def replace():
            other = self.live / "new"
            other.write_bytes(self.registry.read_bytes())
            other.replace(self.registry)
        self.reject_change(replace)

    def test_same_content_rewrite(self):
        self.reject_change(lambda: self.registry.write_bytes(self.registry.read_bytes()))

    def test_oauth_replacement(self):
        def replace():
            other = self.live / "replacement"
            other.write_bytes((self.live / "oauth.sqlite").read_bytes())
            other.replace(self.live / "oauth.sqlite")
        self.reject_change(replace)

    def test_clock_step(self):
        with self.assertRaises(RuntimeError):
            self.run_copy(clock_step)
        self.released()

    def test_wal_growth(self):
        self.reject_change(lambda: self.writer.execute("INSERT INTO padding VALUES(zeroblob(?))",
                                                     (drill.WAL_GROWTH + 1,)))

    def test_stalled_read_is_cancelled(self):
        started = time.monotonic()
        with self.assertRaises(RuntimeError):
            self.run_copy(stalled)
        self.assertTrue(SIGNAL.exists())
        self.assertLess(time.monotonic() - started, 10)
        self.released()

    def test_observer_failure_cancels_copy(self):
        def event_gap():
            raise RuntimeError("event gap")
        with self.assertRaisesRegex(RuntimeError, "event gap"):
            self.run_copy(stalled, event_gap)
        self.released()

    def test_quiet_interval_auth_write(self):
        def change(phase):
            if phase == "quiet" and not self.changed:
                self.auth.execute("INSERT INTO approval VALUES(1,'fixture',0)")
                self.changed = True
        with self.assertRaises(RuntimeError):
            self.run_copy(on_phase=change)
        self.assertTrue(self.changed)

    def test_new_sidecar_rejected(self):
        self.reject_change(lambda: (self.live / "oauth.sqlite-journal").touch())

    def test_replaced_directory(self):
        def replace():
            saved = self.live / "saved"
            replacement = self.live / "replacement"
            replacement.mkdir()
            (replacement / "tokens.json").write_bytes(self.registry.read_bytes())
            self.registry.parent.rename(saved)
            replacement.rename(self.registry.parent)

        parent = self.live / "registry"
        parent.mkdir()
        self.registry = self.registry.rename(parent / "tokens.json")
        self.reject_change(replace)

    def test_late_exit_still_monitored(self):
        calls = 0

        def monitor(phase):
            nonlocal calls
            if phase == "verified":
                calls += 1
                if calls == 3:
                    raise RuntimeError("monitor disconnected")

        with self.assertRaisesRegex(RuntimeError, "monitor disconnected"):
            self.run_copy(delayed_exit, on_phase=monitor)
        self.released()

    def test_final_guard_cannot_approve_late(self):
        def late(phase):
            if phase == "exit":
                self.changed = True
                time.sleep(2)

        with patch.object(drill, "TOTAL_SECONDS", 2), self.assertRaises(RuntimeError):
            self.run_copy(on_phase=late)
        self.assertTrue(self.changed)

    def test_child_alarm_releases_pin_when_parent_monitor_stalls(self):
        def blocked():
            self.writer.execute("INSERT INTO marker DEFAULT VALUES")
            time.sleep(drill.PIN_SECONDS + 0.3)
            self.released()

        with self.assertRaises(RuntimeError):
            self.run_copy(stalled, blocked)
        self.assertTrue(self.changed)

    def test_parent_loss_releases_pin(self):
        parent = multiprocessing.get_context("spawn").Process(target=lose_parent, args=(self.source, self.dest))
        parent.start()
        try:
            parent.join(5)
            self.assertEqual(parent.exitcode, 19)
            self.writer.execute("INSERT INTO marker DEFAULT VALUES")
            self.writer.execute("PRAGMA busy_timeout=1000")
            self.released()
        finally:
            if parent.is_alive():
                parent.kill()
                parent.join()
            parent.close()

    def test_writable_source_mount_refused(self):
        self.source = self.live
        with self.assertRaises(RuntimeError):
            self.run_copy()
        self.assertFalse(any(self.dest.iterdir()))

    def test_busy_auth_aborts(self):
        self.auth.execute("BEGIN EXCLUSIVE")
        try:
            with self.assertRaises(RuntimeError):
                self.run_copy()
        finally:
            self.auth.rollback()


if __name__ == "__main__":
    unittest.main(verbosity=2)
