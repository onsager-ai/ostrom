import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const start = performance.now();
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function runHost(script, args, ssh) {
  const result = ssh
    ? spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", ssh,
      "bash -s -- " + args.map(shellQuote).join(" ")], { input: script, stdio: ["pipe", "inherit", "inherit"] })
    : spawnSync("bash", ["-s", "--", ...args], { input: script, stdio: ["pipe", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`Host step ${args[0]} failed`);
}

try {
  const { values } = parseArgs({ options: {
    sha: { type: "string" }, backup: { type: "string" }, "cli-dir": { type: "string" },
    "target-dir": { type: "string" }, "db-path": { type: "string" }, "restart-cmd": { type: "string" },
    "service-mode": { type: "string" },
  } });
  const sha = values.sha?.toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error("--sha requires a 40-hex Git commit SHA");
  const { backup, "cli-dir": cli, "target-dir": checkout, "db-path": database, "restart-cmd": restart } = values;
  const serviceMode = values["service-mode"] ?? process.env.OSTROM_SERVICE_MODE ?? "user";
  if (!["user", "system"].includes(serviceMode)) throw new Error("--service-mode must be user or system");
  if (backup !== undefined && !isAbsolute(backup)) throw new Error("--backup requires an absolute path on the platform host");
  const testMode = checkout !== undefined || database !== undefined || restart !== undefined;
  if (testMode && ![checkout, database, restart].every((path) => path !== undefined && isAbsolute(path))) {
    throw new Error("Disposable rollback requires absolute --target-dir, --db-path and --restart-cmd paths");
  }
  if (cli === "") throw new Error("--cli-dir requires a checkout path");
  const ssh = testMode ? undefined : process.env.OSTROM_DEPLOY_SSH;
  if (ssh && !/^(?:[\w.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh)) throw new Error("Invalid OSTROM_DEPLOY_SSH");

  const script = readFileSync(new URL("./rollback-ostrom-host.sh", import.meta.url));
  const cliDir = cli === undefined ? undefined : resolve(cli);
  if (cliDir !== undefined) runHost(script, ["check-cli", sha, cliDir, "", "", ""]);
  runHost(script, ["rollback", sha, checkout ?? "", database ?? "", restart ?? "", backup ?? "", serviceMode], ssh);
  if (cliDir !== undefined) runHost(script, ["cli", sha, cliDir, "", "", ""]);
  if (performance.now() - start > 120_000) {
    console.error("Rollback finished after the 120-second target");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Rollback stopped. ${error.message}`);
  process.exitCode = 1;
} finally {
  console.log(`Elapsed ${((performance.now() - start) / 1000).toFixed(2)} seconds`);
}
