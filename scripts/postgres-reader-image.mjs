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
  import assert from "node:assert/strict";
  import { existsSync, readFileSync } from "node:fs";
  import { isDeepStrictEqual } from "node:util";
  import { setTimeout } from "node:timers/promises";

  const [baseUrl] = process.argv.slice(1);
  const { token, wrongTenant, statePath, inbox, previousId, position } = JSON.parse(readFileSync(0, "utf8"));
  for (const name of ["postgres-shadow-probe", "postgres-shadow-changes", "rehearse-postgres-capture", "postgres-capture"]) {
    assert(!existsSync("/app/scripts/" + name + ".mjs"), "Source tooling must stay outside the image");
  }
  const request = async (path, bearer, { signal = AbortSignal.timeout(4_000), body } = {}) => {
    const headers = { connection: "close" };
    if (bearer !== undefined) headers.authorization = "Bearer " + bearer;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(new URL(path, baseUrl), { headers, redirect: "error", signal,
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body) });
    if (path === statePath && response.status === 200) {
      const header = response.headers.get("x-ostrom-shadow-position");
      if (position) {
        assert(isDeepStrictEqual(JSON.parse(header), position), "Wrong shadow position");
        assert.equal(response.headers.get("cache-control"), "private, no-store");
      } else {
        assert.equal(header, null);
      }
    }
    return { status: response.status, body: await response.json() };
  };

  const authPath = position ? statePath : "/v1/ready";
  const startup = AbortSignal.timeout(10_000);
  let unauthenticated;
  while (!unauthenticated) {
    try {
      unauthenticated = await request(authPath, undefined, { signal: startup });
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await setTimeout(200, undefined, { signal: startup });
    }
  }
  const forbidden = await request(authPath, wrongTenant);
  const ready = await request("/v1/ready", token);
  const state = await request(statePath, token);
  const lanes = await request("/v1/lanes", token);
  const summary = await request("/v1/health/summary?compact=true", token);
  let messageId;
  if (inbox) {
    const body = { to: "recipient", kind: "work_request", body: "Synthetic review", clientRequestId: "image-restart" };
    const sent = await request("/v1/messages/send", inbox.sender, { body });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.deduplicated, previousId !== undefined);
    const message = sent.body.message;
    messageId = message.id;
    assert.ok(messageId);
    assert.equal(message.senderLaneSlug, "fixture-lane");
    assert.equal(message.targetLaneSlug, "recipient");
    const unread = "/v1/messages?inbox=true&unread=1";
    assert.deepEqual(await request(unread, inbox.recipient), { status: 200, body: [message] });
    if (previousId !== undefined) {
      assert.equal(messageId, previousId);
      const ack = "/v1/messages/" + encodeURIComponent(messageId) + "/ack";
      assert.equal((await request(ack, inbox.sender, { body: {} })).status, 403);
      const result = await request(ack, inbox.recipient, { body: {} });
      assert.equal(result.status, 200);
      assert.equal(result.body.status, "acked");
      assert.deepEqual(await request(ack, inbox.recipient, { body: {} }), result);
      assert.deepEqual(await request(unread, inbox.recipient), { status: 200, body: [] });
    }
  }
  console.log(JSON.stringify({ unauthenticated, forbidden, ready, state, summary, lanesStatus: lanes.status, messageId }));
`;

export async function checkReaderImage({ dsnPath, tokensPath, token, wrongTenant, tenant, expected, asOf, profile = "reader", inbox }) {
  const postgresId = process.env.READER_IMAGE_POSTGRES_ID;
  assert(postgresId, "Expected the disposable CI PostgreSQL service ID");
  assert(["reader", "service", "shadow"].includes(profile));
  const shadow = profile === "shadow";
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
`, shadow ? "reader" : profile]));
  if (shadow) {
    assert(expected.position, "Expected a tracked snapshot");
    command.push("node", "scripts/serve-postgres-shadow.mjs", "--http-listen", "fly-local-6pn:8080",
      "--dsn-file", "/run/ostrom/reader.url", "--http-tokens-file", "/run/ostrom/reader-tokens.json");
  }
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
    const check = (previousId) => {
      const output = run("docker", ["exec", "--interactive", container, "node", "--input-type=module",
        "--eval", probe, `http://[${readerIp}]:8080`], {
        input: JSON.stringify({ token, wrongTenant, statePath, inbox, previousId, position: expected.position }), timeout: 25_000,
      });
      try {
        return JSON.parse(output);
      } catch {
        throw new Error("Reader image probe did not return a JSON report");
      }
    };
    const responses = check();
    const { unauthenticated, forbidden, ready, state } = responses;
    assert.equal(responses.summary.status, profile === "service" ? 200 : 403);
    if (profile === "service") {
      const revision = run("docker", ["image", "inspect", "--format",
        '{{index .Config.Labels "org.opencontainers.image.revision"}}', "ostrom-reader:ci"]);
      assert.match(revision, /^[a-f0-9]{40}$/);
      if (process.env.GITHUB_SHA) assert.equal(revision, process.env.GITHUB_SHA);
      assert.equal(responses.summary.body.build.sha, revision);
      assert.equal(responses.summary.body.activeRuns, expected.ready.activeRuns);
    }
    assert.equal(responses.lanesStatus, profile === "service" ? 200 : 403, "Only the service exposes lane reads");
    assert.equal(unauthenticated.status, 401, "Reader image must require a bearer token");
    assert.equal(forbidden.status, 403, "Reader image must reject the wrong tenant");
    assert(forbidden.body.code === "tenant_forbidden", "Expected a tenant binding denial");
    if (shadow) {
      assert.equal(ready.status, 403, "A shadow cannot report application readiness");
    } else {
      assert.equal(ready.status, 200, "Reader image /v1/ready");
      assert(isDeepStrictEqual(ready.body, { ok: true, ...expected.ready }), "Image readiness must match SQLite");
    }
    assert.equal(state.status, 200, "Reader image /v1/current-state");
    assert(isDeepStrictEqual(state.body, expected.state), "Image current state must match SQLite");

    const stop = () => {
      run("docker", ["kill", "--signal", "SIGTERM", container]);
      assert.equal(run("docker", ["wait", container], { timeout: 15_000 }), "0", "Reader image SIGTERM exit code");
    };
    stop();
    if (inbox) {
      assert.ok(responses.messageId);
      run("docker", ["start", container]);
      assert.equal(check(responses.messageId).messageId, responses.messageId);
      stop();
    }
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
