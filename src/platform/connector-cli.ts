import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

import { loadConnectorServerKeyFingerprint } from "./config.ts";
import { ConnectorCredentialError, ConnectorEnvironmentError, runConnectorDaemon, runConnectorPair } from "./connector-daemon.ts";
import { resolveConnectorHostId } from "./connector-state.ts";

const usage = `usage: ostrom connect [--name <label>] [--server <url>] [--server-key-fingerprint <64-hex>]
                      [--t3-url <url>] [--state-dir <dir>]
       ostrom connect --daemon [--host-id <id>] [--state-dir <dir>] [--t3-url <url>]

For operator and systemd use only. Run on the host that serves the local T3 endpoint.
Set OSTROM_CONNECTOR_SERVER to the Ostrom HTTPS origin and OSTROM_CONNECTOR_HOST_ID
to select a paired host. Pairing requires the SHA-256 fingerprint of the server's
signing key from a trusted source. Set OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT in the
environment or in $XDG_CONFIG_HOME/ostrom/connector.env (default ~/.config/ostrom/connector.env).
The connector uses OSTROM_CONNECTOR_STATE_DIR, or otherwise $XDG_STATE_HOME/ostrom
(default ~/.local/state/ostrom).
OSTROM_T3_URL defaults to http://127.0.0.1:3773 when pairing. If T3 requires a bearer,
set OSTROM_T3_TOKEN_PATH to a separate local mode-0600 file before pairing.
Set OSTROM_M4_CHIEF_PM_SESSION_ID and/or OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID to protect
the Chief PM target. Allow full access only by setting runtimeCeiling in local state.
`;

interface ConnectorIO {
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
}

export async function runConnectorCli(argv: readonly string[], {
  stdout = process.stdout, stderr = process.stderr, env = process.env, fetcher = fetch,
}: ConnectorIO = {}): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean", short: "h" },
        daemon: { type: "boolean" },
        name: { type: "string" },
        server: { type: "string" },
        "server-key-fingerprint": { type: "string" },
        "t3-url": { type: "string" },
        "state-dir": { type: "string" },
        "host-id": { type: "string" },
      },
    }));
    if (values.daemon && (values.name !== undefined || values.server !== undefined)) throw new Error("--name and --server are for pairing");
    if (values.daemon && values["server-key-fingerprint"] !== undefined) throw new Error("--server-key-fingerprint is for pairing");
    if (!values.daemon && values["host-id"] !== undefined) throw new Error("--host-id requires --daemon");
  } catch (error) {
    stderr.write(`ostrom connect: ${(error as Error).message}\n`);
    return 2;
  }
  if (values.help) {
    stdout.write(usage);
    return 0;
  }
  const serverUrl = values.server ?? env.OSTROM_CONNECTOR_SERVER;
  if (!values.daemon && !serverUrl) {
    stderr.write("ostrom connect: set --server or OSTROM_CONNECTOR_SERVER\n");
    return 2;
  }
  const xdgState = env.XDG_STATE_HOME ?? "";
  const stateDir = values["state-dir"] ?? env.OSTROM_CONNECTOR_STATE_DIR ??
    join(isAbsolute(xdgState) ? xdgState : join(homedir(), ".local", "state"), "ostrom");
  const t3Url = values["t3-url"] ?? env.OSTROM_T3_URL;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const options = { stateDir, fetcher, signal: controller.signal, ...(t3Url === undefined ? {} : { t3Url }) };
  try {
    if (values.daemon) {
      const hostId = values["host-id"] ?? env.OSTROM_CONNECTOR_HOST_ID ?? await resolveConnectorHostId(stateDir);
      await runConnectorDaemon({ ...options, env, hostId });
    } else {
      const { OSTROM_T3_TOKEN_PATH: t3TokenPath, OSTROM_M4_CHIEF_PM_SESSION_ID: chiefPmSessionId,
        OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: chiefPmEnvironmentId } = env;
      const serverKeyFingerprint = values["server-key-fingerprint"] ?? env.OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT ??
        await loadConnectorServerKeyFingerprint(env);
      const paired = await runConnectorPair({
        ...options, hostLabel: values.name ?? hostname(), serverUrl: serverUrl!, serverKeyFingerprint,
        ...(t3TokenPath === undefined ? {} : { t3TokenPath }),
        ...(chiefPmSessionId === undefined ? {} : { chiefPmSessionId }),
        ...(chiefPmEnvironmentId === undefined ? {} : { chiefPmEnvironmentId }),
        onCode: ({ userCode, keyFingerprint, expiresAt }) => {
          stdout.write(`Pairing code ${userCode}\nKey fingerprint ${keyFingerprint}\nExpires ${expiresAt}\n`);
        },
      });
      stdout.write(`Paired ${paired.hostId} until ${paired.expiresAt}\n`);
    }
    return 0;
  } catch (error) {
    if (controller.signal.aborted && values.daemon && !(error instanceof ConnectorCredentialError)) return 0;
    const message = error instanceof Error ? error.message : "Connector failed";
    stderr.write(`ostrom connect: ${message}\n`);
    if (message.includes("does not match the configured pin") && message.includes("approved")) {
      stderr.write("ostrom connect: WARNING: pairing was approved; unlink this host in Ostrom Control.\n");
    }
    // The service uses this exit status to stop restarting on credentials or pairing identity errors.
    return values.daemon && (error instanceof ConnectorCredentialError || error instanceof ConnectorEnvironmentError) ? 3 : 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
