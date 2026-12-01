import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const root = process.cwd();
const wrapper = join(root, "contrib/systemd/ostrom-pricing-pilot-import.sh");
const report = '{"report":"exact json"}\n';

function fixture(thermalExit = "0", producerExit = "0") {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pricing-pilot-"));
  const bin = join(dir, "bin");
  const script = join(dir, "pricing.py");
  const log = join(dir, "calls.log");
  const stdin = join(dir, "stdin.json");
  const producerArgs = join(dir, "producer.args");
  const writeExe = (name: string, body: string) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(script, "# producer fixture\n");
  writeExe("agent-workbench", 'if [ "$THERMAL_EXIT" != 0 ]; then exit "$THERMAL_EXIT"; fi; shift 4; exec "$@"');
  writeExe("nice", 'shift 2; exec "$@"');
  writeExe("ionice", 'shift 1; exec "$@"');
  writeExe("python3", `printf '%s\\n' "$@" > "$PRODUCER_ARGS"; printf '%s' "$REPORT"; exit "$PRODUCER_EXIT"`);
  writeExe("ssh", `printf 'ssh %s\\n' "$*" >> "$CALLS"; cat > "$STDIN_FILE"`);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: dir,
    SEMON_PRICING_SCRIPT: script,
    SEMON_BIN: "/tmp/semon-fixture",
    OSTROM_REMOTE_HOST: "example.invalid",
    THERMAL_EXIT: thermalExit,
    PRODUCER_EXIT: producerExit,
    REPORT: report,
    CALLS: log,
    STDIN_FILE: stdin,
    PRODUCER_ARGS: producerArgs,
    SINCE_UTC: "2026-12-01T02:00:00Z",
    UNTIL_UTC: "2026-12-01T04:00:00Z",
  };
  return { env, log, stdin, producerArgs, script, cleanup };
}

test("thermal deferral exits successfully without SSH", () => {
  const f = fixture("75");
  try {
    const result = spawnSync("bash", [wrapper], { env: f.env, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /thermal gate deferred pricing-pilot import \(exit 75\); skipping/);
    assert.equal(existsSync(f.log), false);
  } finally { f.cleanup(); }
});

test("producer failure exits with its status without SSH", () => {
  const f = fixture("0", "1");
  try {
    const result = spawnSync("bash", [wrapper], { env: f.env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(existsSync(f.log), false);
  } finally { f.cleanup(); }
});

test("missing producer script fails without SSH", () => {
  const f = fixture();
  try {
    f.env.SEMON_PRICING_SCRIPT = join(f.script, "missing");
    const result = spawnSync("bash", [wrapper], { env: f.env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Semon pricing pilot script not found/);
    assert.equal(existsSync(f.log), false);
  } finally { f.cleanup(); }
});

test("success sends the exact report and producer window to SSH", () => {
  const f = fixture();
  try {
    const result = spawnSync("bash", [wrapper], { env: f.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(f.producerArgs, "utf8").trim().split("\n"), [
      f.script, "--semon", "/tmp/semon-fixture", "--since", "2026-12-01T02:00:00Z", "--until", "2026-12-01T04:00:00Z",
    ]);
    assert.equal(readFileSync(f.stdin, "utf8"), report);
    assert.match(readFileSync(f.log, "utf8"), /-- example\.invalid "\$HOME\/\.local\/bin\/ostrom" --json spend record-pricing-pilot --stdin-json/);
  } finally { f.cleanup(); }
});

test("systemd units keep the daily off-peak schedule and resource limits", () => {
  const service = readFileSync(join(root, "contrib/systemd/ostrom-pricing-pilot-import.service"), "utf8");
  const timer = readFileSync(join(root, "contrib/systemd/ostrom-pricing-pilot-import.timer"), "utf8");
  for (const expected of ["CPUQuota=15%", "Nice=19", "IOSchedulingClass=idle", "MemoryMax=128M"]) assert.ok(service.includes(expected));
  assert.ok(timer.includes("OnCalendar=*-*-* 04:20:00 UTC"));
});
