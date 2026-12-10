"""One hosted rehearsal of the stopped rollback in docs/running.md."""

from contextlib import closing
import json
import os
from pathlib import Path
import shlex
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time


ORIGIN = "https://github.com/onsager-ai/ostrom.git"
CANDIDATE = "88a87841768cf722b5b7514b1343dc1c5a4fa648"
DEPLOYED = "8fabe9f1ebaf96a3b836d949403f777d8c927ef7"
TREES = {
    CANDIDATE: "1c195a745636d7d0960ab07f4b5160d8bf7e0774",
    DEPLOYED: "c1b4c9e41d94400fe7e67690e141bfc84c4d1771",
}
TABLES = ("product", "lane_checkpoints", "github_merged_pr", "recent_host_incident", "recent_seen")
PRODUCT_ID = "release-kit"
SEED = """
import { DatabaseSync } from "node:sqlite";
import { ProductCardStore } from "./src/platform/product-card-store.ts";
import { PlatformStore } from "./src/platform/store.ts";

const at = "2026-12-04T14:20:00.000Z";
const path = process.argv[2];
const store = PlatformStore.open(path, { now: () => at });
const owner = store.upsertAgent({ id: "release-owner", externalRef: "release-thread", role: "manager",
  hostId: "example-host", connectorKind: "t3", label: "Release manager", status: "active" });
const lane = store.createLane({ slug: "release", name: "Release Kit", ownerAgentId: owner.id });
store.addCheckpointAsOwner("release-thread", { kind: "shipped", summary: "Published reports",
  ownerLine: "Release Kit made reports easier to find." });
store.upsertGitHubMergedPrs([{ repository: "example/release", number: 1, mergedAt: at,
  mergeSha: "a".repeat(40), title: "Publish reports" }]);
store.rememberHostIncidents([{ id: "disk-alert", name: "DiskUsageCritical", host: "example-host",
  severity: "critical", summary: "Disk space is low", startsAt: at }], at);
store.markRecentSeen("viewer", ["shipment"]);
store.close();

const db = new DatabaseSync(path);
const product = new ProductCardStore(db, () => at).set({
  id: "release-kit", summary: "Release reports", ownerLaneId: lane.id, interfaces: [], users: ["owner"],
  links: { repo: "example/release", docs: [] }, updatedBy: "fixture-writer",
});
db.close();
console.log(JSON.stringify(product));
"""


def run(args, *, cwd=None, env=None, capture=False, input=None, timeout=45):
    return subprocess.run(
        args, cwd=cwd, env=env, check=True, text=True, input=input, timeout=timeout,
        stdout=subprocess.PIPE if capture else None,
    ).stdout


def git(cwd, *args):
    return run(["git", *args], cwd=cwd, capture=True).strip()


def verify_checkout(cwd, sha, label):
    head = git(cwd, "rev-parse", "HEAD")
    tree = git(cwd, "rev-parse", "HEAD^{tree}")
    assert (head, tree) == (sha, TREES[sha]), (head, tree, sha)
    print(f"{label}: head={head}, tree={tree}")


def db_state(path, label, expected_version):
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        assert db.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        markers = [row[0] for row in db.execute("SELECT version FROM platform_schema_version ORDER BY version")]
        assert markers == list(range(1, expected_version + 1)), markers
        records = {name: db.execute(f"SELECT * FROM {name}").fetchall() for name in TABLES}
        counts = {name: len(rows) for name, rows in records.items()}
        print(f"{label}: marker={markers[-1]}, marker_count={len(markers)}, records={json.dumps(counts)}")
        return records


def prepare_backup(source, target):
    with target.open("xb"):
        pass
    with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as live:
        with closing(sqlite3.connect(target)) as copy, copy:
            live.backup(copy)
            version = "SELECT max(version) FROM platform_schema_version"
            assert copy.execute(version).fetchone() == (58,)
            assert copy.execute("DELETE FROM platform_schema_version WHERE version = 58").rowcount == 1
            assert copy.execute(version).fetchone() == (57,)


def isolated_env(sandbox):
    return {
        "PATH": os.environ["PATH"],
        "XDG_CONFIG_HOME": str(sandbox / "config"),
        "XDG_STATE_HOME": str(sandbox / "state"),
        "GH_CONFIG_DIR": str(sandbox / "gh-config"),
        "GH_PROMPT_DISABLED": "1",
    }


def start_runtime(sandbox, label, sha):
    checkout = sandbox / "target"
    verify_checkout(checkout, sha, label)
    pidfile = sandbox / "runtime.pid"
    assert not pidfile.exists()
    logfile = sandbox / f"{label}.log"
    socket = sandbox / "platform.sock"
    with logfile.open("w") as log:
        process = subprocess.Popen([
            "node", "src/platform/cli.ts", "serve", "--db", str(sandbox / "platform.sqlite"),
            "--socket", str(socket), "--owner-interaction-poll-ms", "0",
            "--tracked-repos-file", str(sandbox / "repos.json"),
        ], cwd=checkout, env=isolated_env(sandbox), stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    pidfile.write_text(str(process.pid))
    for _ in range(50):
        if process.poll() is not None:
            break
        reply = subprocess.run([
            "curl", "--silent", "--fail", "--max-time", "1", "--noproxy", "*",
            "--unix-socket", str(socket), "http://localhost/v1/health",
        ], capture_output=True, text=True)
        if reply.returncode == 0 and json.loads(reply.stdout) == {"ok": True}:
            print(f"{label}: /v1/health HTTP 200 (ok=true)")
            return process
        time.sleep(0.2)
    raise RuntimeError(f"{label} failed health: {logfile.read_text()}")


def stop_runtime(sandbox, process=None):
    pidfile = sandbox / "runtime.pid"
    if not pidfile.exists():
        return
    pid = int(pidfile.read_text())
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    if process is not None:
        assert process.wait(timeout=10) == 0, process.returncode
    else:
        # The rollback script's restart command owns this daemon's original parent.
        for _ in range(100):
            state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
            if state.returncode == 1 or state.stdout.lstrip().startswith("Z"):
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Schema 57 daemon did not stop")
    assert not (sandbox / "platform.sock").exists(), "Daemon has not removed its socket"
    pidfile.unlink()


def read_product(sandbox, expected, label):
    actual = json.loads(run([
        "node", "src/platform/ostrom-cli.ts", "product", "show", PRODUCT_ID,
        "--socket", str(sandbox / "platform.sock"), "--json",
    ], cwd=sandbox / "target", env=isolated_env(sandbox), capture=True, timeout=15))
    assert {key: actual[key] for key in expected} == expected, actual
    print(f"{label}: live Product CLI returned all {len(expected)} persisted fields for {PRODUCT_ID}")


def rehearse(sandbox):
    checkout = sandbox / "target"
    source = sandbox / "candidate-cli"
    database = sandbox / "platform.sqlite"
    prepared = sandbox / "schema-57.bak"
    (sandbox / "repos.json").write_text("[]")
    run(["git", "clone", "--quiet", "--no-checkout", "--single-branch", "--branch", "main", ORIGIN, str(checkout)])
    git(checkout, "fetch", "--quiet", "--no-tags", "origin", CANDIDATE)
    git(checkout, "merge-base", "--is-ancestor", DEPLOYED, "origin/main")
    # The real rollback CLI requires a clean main in its disposable target.
    git(checkout, "reset", "--hard", CANDIDATE)
    git(checkout, "worktree", "add", "--quiet", "--detach", str(source), CANDIDATE)
    git(checkout, "diff", "--exit-code", CANDIDATE, DEPLOYED, "--", "package.json", "package-lock.json")
    run(["npm", "ci", "--omit=dev"], cwd=checkout, timeout=120)
    verify_checkout(source, CANDIDATE, "Rollback script source")
    process = start_runtime(sandbox, "Initial schema 58", CANDIDATE)
    empty = db_state(database, "Schema 58 after startup", 58)
    assert all(not rows for rows in empty.values()), empty
    product = json.loads(run(["node", "--input-type=module", "-", str(database)], cwd=checkout,
                             input=SEED, capture=True))
    read_product(sandbox, product, "Initial schema 58")
    stop_runtime(sandbox, process)
    original = db_state(database, "Stopped original database", 58)
    assert all(len(rows) == 1 for rows in original.values()), original
    assert "Release Kit made reports easier to find." in original["lane_checkpoints"][0]
    assert "a" * 40 in original["github_merged_pr"][0]
    assert "Publish reports" in original["github_merged_pr"][0]
    assert "Disk space is low" in original["recent_host_incident"][0]
    assert "shipment" in original["recent_seen"][0]
    prepare_backup(database, prepared)
    assert db_state(prepared, "Prepared backup", 57) == original

    restart = sandbox / "restart"
    restart.write_text("#!/bin/sh\nexec " + shlex.join([
        sys.executable, "-u", str(Path(__file__).resolve()), "restart", str(sandbox),
    ]) + "\n")
    restart.chmod(0o700)
    run([
        "node", "scripts/rollback-ostrom.mjs", "--sha", DEPLOYED, "--backup", str(prepared),
        "--target-dir", str(checkout), "--db-path", str(database), "--restart-cmd", str(restart),
    ], cwd=source, env=isolated_env(sandbox), timeout=125)
    safety = list(sandbox.glob("platform.sqlite.pre-rollback-*.bak"))
    assert len(safety) == 1, safety
    assert safety[0].stat().st_mode & 0o777 == 0o600
    assert db_state(safety[0], "Rollback safety copy", 58) == original
    assert db_state(database, "Restored schema 57 after daemon restart", 57) == original
    read_product(sandbox, product, "Restored schema 57")
    stop_runtime(sandbox)

    git(checkout, "reset", "--hard", CANDIDATE)
    process = start_runtime(sandbox, "Reapplied schema 58", CANDIDATE)
    assert db_state(database, "Reapplied database", 58) == original
    read_product(sandbox, product, "Reapplied schema 58")
    stop_runtime(sandbox, process)
    print("PASS: Both real runtimes served the seeded product and all Home rows survived.")


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == "restart":
        start_runtime(Path(sys.argv[2]), "Restarted schema 57", DEPLOYED)
    else:
        assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        print("Hosted workflow head:", git(Path.cwd(), "rev-parse", "HEAD"))
        print("Hosted workflow tree:", git(Path.cwd(), "rev-parse", "HEAD^{tree}"))
        with tempfile.TemporaryDirectory(prefix="ostrom-") as directory:
            sandbox = Path(directory)
            try:
                rehearse(sandbox)
            finally:
                stop_runtime(sandbox)
