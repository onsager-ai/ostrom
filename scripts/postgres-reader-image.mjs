import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const readerIp = "fdaa:0:0:1::10";

function run(command, args, { input, timeout = 8_000 } = {}) {
  const result = spawnSync(command, args, { input, timeout, killSignal: "SIGKILL", encoding: "utf8" });
  // Keep subprocess output out of CI diagnostics, including on failure.
  const operation = `${command} ${args[0]}`;
  assert(!result.error, `${operation} failed (${result.error?.code})`);
  assert.equal(result.status, 0, `${operation} failed (${result.signal ?? "exit status"})`);
  return result.stdout.trim();
}

// Run inside the reader container so the private IPv6 listener needs no published port.
const probe = `
  import { readFileSync } from "node:fs";
  import { setTimeout } from "node:timers/promises";

  const [baseUrl] = process.argv.slice(1);
  const { token, wrongTenant, statePath } = JSON.parse(readFileSync(0, "utf8"));
  const request = async (path, bearer, signal = AbortSignal.timeout(4_000)) => {
    const headers = { connection: "close" };
    if (bearer !== undefined) headers.authorization = "Bearer " + bearer;
    const response = await fetch(new URL(path, baseUrl), { headers, redirect: "error", signal });
    return { status: response.status, body: await response.json() };
  };

  const startup = AbortSignal.timeout(10_000);
  let unauthenticated;
  while (!unauthenticated) {
    try {
      unauthenticated = await request("/v1/ready", undefined, startup);
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await setTimeout(200, undefined, { signal: startup });
    }
  }
  const forbidden = await request("/v1/ready", wrongTenant);
  const ready = await request("/v1/ready", token);
  const state = await request(statePath, token);
  const lanes = await request("/v1/lanes", token);
  console.log(JSON.stringify({ unauthenticated, forbidden, ready, state, lanesStatus: lanes.status }));
`;

export async function checkReaderImage({ dsnPath, tokensPath, token, wrongTenant, tenant, expected, asOf, profile = "reader" }) {
  const postgresId = process.env.READER_IMAGE_POSTGRES_ID;
  assert(postgresId, "Expected the disposable CI PostgreSQL service ID");
  assert(["reader", "service"].includes(profile));
  const [dsnGuestPath, tokensGuestPath, command] = JSON.parse(run("python3", ["-c", `
import json, shlex, sys, tomllib
profile = sys.argv[1]
with open("deploy/fly." + profile + ".toml", "rb") as config:
    details = tomllib.load(config)
assert not details.get("services") and not details.get("http_service")
paths = {file["secret_name"]: file["guest_path"] for file in details["files"]}
prefix = "OSTROM_" + profile.upper()
command = shlex.split(details["processes"]["app"]) if profile == "service" else []
print(json.dumps([paths[prefix + "_DSN_B64"], paths[prefix + "_TOKENS_B64"], command]))
`, profile]));
  const dir = mkdtempSync(join(tmpdir(), "ostrom-reader-image-"));
  const network = basename(dir);
  const container = `${network}-reader`;
  const cleanup = [() => rmSync(dir, { recursive: true, force: true })];
  let failure;
  try {
    const fixtureDsn = new URL(readFileSync(dsnPath, "utf8").trim());
    fixtureDsn.hostname = "pg-fixture";
    const imageDsnPath = join(dir, "reader.url");
    writeFileSync(imageDsnPath, fixtureDsn.href + "\n", { mode: 0o600 });

    run("docker", ["network", "create", "--internal", "--ipv6", "--subnet", "fdaa:0:0:1::/64", network]);
    cleanup.push(() => run("docker", ["network", "rm", network]));
    run("docker", ["network", "connect", "--alias", "pg-fixture", network, postgresId]);
    cleanup.push(() => run("docker", ["network", "disconnect", network, postgresId]));
    cleanup.push(() => {
      const id = run("docker", ["ps", "--all", "--quiet", "--filter", `name=^/${container}$`]);
      if (id) run("docker", ["rm", "--force", id]);
    });
    run("docker", ["run", "--detach", "--pull=never", "--name", container,
      "--network", network, "--ip6", readerIp, "--add-host", `fly-local-6pn=${readerIp}`,
      "--env", "OSTROM_DEPLOYMENT_MODE=fly", "--env", `OSTROM_TENANT_ID=${tenant}`,
      "--mount", `type=bind,src=${imageDsnPath},dst=${dsnGuestPath},readonly`,
      "--mount", `type=bind,src=${tokensPath},dst=${tokensGuestPath},readonly`,
      "ostrom-reader:ci", ...command]);

    const statePath = "/v1/current-state?asOf=" + encodeURIComponent(asOf);
    const output = run("docker", ["exec", "--interactive", container, "node", "--input-type=module",
      "--eval", probe, `http://[${readerIp}]:8080`], {
      input: JSON.stringify({ token, wrongTenant, statePath }), timeout: 25_000,
    });
    let responses;
    try {
      responses = JSON.parse(output);
    } catch {
      throw new Error("Reader image probe did not return a JSON report");
    }
    const { unauthenticated, forbidden, ready, state } = responses;
    assert.equal(responses.lanesStatus, profile === "service" ? 200 : 403, "Only the service exposes lane reads");
    assert.equal(unauthenticated.status, 401, "Reader image must require a bearer token");
    assert.equal(forbidden.status, 403, "Reader image must reject the wrong tenant");
    assert(forbidden.body.code === "tenant_forbidden", "Expected a tenant binding denial");
    assert.equal(ready.status, 200, "Reader image /v1/ready");
    assert(isDeepStrictEqual(ready.body, { ok: true, ...expected.ready }), "Image readiness must match SQLite");
    assert.equal(state.status, 200, "Reader image /v1/current-state");
    assert(isDeepStrictEqual(state.body, expected.state), "Image current state must match SQLite");

    run("docker", ["kill", "--signal", "SIGTERM", container]);
    assert.equal(run("docker", ["wait", container], { timeout: 15_000 }), "0", "Reader image SIGTERM exit code");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors = [];
    for (const dispose of cleanup.reverse()) {
      try {
        dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Reader image fixture cleanup failed", { cause: failure });
  }
}
