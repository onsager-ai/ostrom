import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { parseArgs } from "node:util";

import { defaultConnectorT3TokenPath, loadConnectorEnv } from "./config.ts";
import { ConnectorCredentialError, ConnectorEnvironmentError, runConnectorDaemon, runConnectorPair } from "./connector-daemon.ts";
import { readConnectorState, resolveConnectorHostId, writeConnectorState } from "./connector-state.ts";
import { authorizeConnectorT3 } from "./connector-t3-oauth.ts";
import type { ConnectorT3OAuthOptions } from "./connector-t3-oauth.ts";
import { isLocalT3AuthError, localT3AuthMessage } from "./t3-local-adapter.ts";

const usage = `usage: ostrom connect [--name <label>] [--server <url>] [--server-key-fingerprint <64-hex>]
                      [--state-dir <dir>]
       ostrom connect --renew-t3-token [--host-id <id>] [--state-dir <dir>]
       ostrom connect --daemon [--host-id <id>] [--state-dir <dir>]

Run on the host that serves T3. The CLI reads $XDG_CONFIG_HOME/ostrom/connector.env
(default ~/.config/ostrom/connector.env). Flags override environment variables,
which override the file. Pairing requires OSTROM_CONNECTOR_SERVER and the trusted
OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT. OSTROM_CONNECTOR_HOST_ID selects a paired
host. OSTROM_CONNECTOR_STATE_DIR defaults to $XDG_STATE_HOME/ostrom (~/.local/state/ostrom).
For operator and systemd use only.
Use --t3-url or OSTROM_T3_URL for loopback MCP (default http://127.0.0.1:3773).
Use --t3-token-path or OSTROM_T3_TOKEN_PATH for the mode-0600 bearer file (default
$XDG_CONFIG_HOME/ostrom/t3-local-token for new authorizations).
To authorize in a browser, use --t3-oauth-origin or OSTROM_T3_OAUTH_ORIGIN to select
the browser's T3 origin. Use --callback-port to select a fixed loopback port.
Set OSTROM_M4_CHIEF_PM_SESSION_ID and/or OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID to protect
the Chief PM target.
`;

interface ConnectorIO {
  stdin?: Readable;
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
}

export async function runConnectorCli(argv: readonly string[], {
  stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, fetcher = fetch,
}: ConnectorIO = {}): Promise<number> {
  let values;
  let callbackPort = 0;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean", short: "h" },
        daemon: { type: "boolean" },
        "renew-t3-token": { type: "boolean" },
        name: { type: "string" },
        server: { type: "string" },
        "server-key-fingerprint": { type: "string" },
        "t3-url": { type: "string" },
        "t3-oauth-origin": { type: "string" },
        "t3-token-path": { type: "string" },
        "callback-port": { type: "string" },
        "state-dir": { type: "string" },
        "host-id": { type: "string" },
      },
    }));
    if (values.daemon && values["renew-t3-token"]) throw new Error("--daemon and --renew-t3-token are mutually exclusive");
    const pairedHost = values.daemon || values["renew-t3-token"];
    if (pairedHost && (values.name !== undefined || values.server !== undefined || values["server-key-fingerprint"] !== undefined)) {
      throw new Error("--name, --server and --server-key-fingerprint are for pairing");
    }
    if (!pairedHost && values["host-id"] !== undefined) throw new Error("--host-id requires --daemon or --renew-t3-token");
    if (values.daemon && (values["t3-oauth-origin"] !== undefined || values["callback-port"] !== undefined)) {
      throw new Error("--t3-oauth-origin and --callback-port are for T3 authorization");
    }
    if (values["callback-port"] !== undefined) {
      callbackPort = Number(values["callback-port"]);
      if (!/^\d{1,5}$/.test(values["callback-port"]) || callbackPort < 1 || callbackPort > 65_535) {
        throw new Error("--callback-port must be a port from 1 to 65535");
      }
    }
  } catch (error) {
    stderr.write(`ostrom connect: ${(error as Error).message}\n`);
    return 2;
  }
  if (values.help) {
    stdout.write(usage);
    return 0;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const settings = await loadConnectorEnv(env);
    const serverUrl = values.server ?? settings.OSTROM_CONNECTOR_SERVER;
    if (!values.daemon && !values["renew-t3-token"] && !serverUrl) {
      stderr.write("ostrom connect: set --server or OSTROM_CONNECTOR_SERVER\n");
      return 2;
    }
    const xdgState = env.XDG_STATE_HOME ?? "";
    const stateDir = values["state-dir"] ?? settings.OSTROM_CONNECTOR_STATE_DIR ??
      join(isAbsolute(xdgState) ? xdgState : join(homedir(), ".local", "state"), "ostrom");
    const t3Url = values["t3-url"] ?? settings.OSTROM_T3_URL;
    const t3TokenPath = values["t3-token-path"] ?? settings.OSTROM_T3_TOKEN_PATH;
    const signal = controller.signal;
    const options = { stateDir, fetcher, signal, ...(t3Url === undefined ? {} : { t3Url }) };
    const oauth: ConnectorT3OAuthOptions = {
      oauthOrigin: values["t3-oauth-origin"] ?? settings.OSTROM_T3_OAUTH_ORIGIN,
      callbackPort,
      input: stdin ?? (process.stdin.isTTY ? process.stdin : undefined),
      onApproval: (url) => {
        stdout.write(`Open this URL in your browser and approve with approval-required access:\n${url.href}\n`);
        stdout.write("If your browser cannot reach the callback, paste the redirected URL here and press Enter. The code expires after 60 seconds.\n");
      },
    };
    const getHostId = () => values["host-id"] ?? settings.OSTROM_CONNECTOR_HOST_ID ?? resolveConnectorHostId(stateDir);
    if (values.daemon) {
      await runConnectorDaemon({
        ...options, env: settings, hostId: await getHostId(), ...(t3TokenPath === undefined ? {} : { t3TokenPath }),
      });
    } else if (values["renew-t3-token"]) {
      const hostId = await getHostId();
      const state = await readConnectorState(stateDir, hostId);
      if (!state.t3EnvironmentId) throw new ConnectorEnvironmentError("Connector has no paired T3 environment. Pair this host again.");
      const path = t3TokenPath ?? state.t3TokenPath ?? defaultConnectorT3TokenPath(env);
      await authorizeConnectorT3({ t3Url: t3Url ?? state.t3Url, t3TokenPath: path, oauth, signal }, state.t3EnvironmentId);
      const current = await readConnectorState(stateDir, hostId);
      if (current.t3TokenPath !== path) await writeConnectorState(stateDir, { ...current, t3TokenPath: path });
      stdout.write(`Renewed local T3 MCP token at ${path}. Start or restart ostrom-connector.service.\n`);
    } else {
      const { OSTROM_M4_CHIEF_PM_SESSION_ID: chiefPmSessionId, OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: chiefPmEnvironmentId } = settings;
      const serverKeyFingerprint = values["server-key-fingerprint"] ?? settings.OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT;
      const paired = await runConnectorPair({
        ...options, hostLabel: values.name ?? hostname(), serverUrl: serverUrl!, serverKeyFingerprint,
        t3TokenPath: t3TokenPath ?? defaultConnectorT3TokenPath(env), t3OAuth: oauth,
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
    const localAuthFailure = isLocalT3AuthError(error);
    if (controller.signal.aborted && values.daemon && !(error instanceof ConnectorCredentialError) && !localAuthFailure) return 0;
    const message = localAuthFailure ? localT3AuthMessage : error instanceof Error ? error.message : "Connector failed";
    stderr.write(`ostrom connect: ${message}\n`);
    if (message.includes("does not match the configured pin") && message.includes("approved")) {
      stderr.write("ostrom connect: WARNING: pairing was approved; unlink this host in Ostrom Control.\n");
    }
    // The service uses this exit status to stop restarting on credentials or pairing identity errors.
    return values.daemon && (error instanceof ConnectorCredentialError || error instanceof ConnectorEnvironmentError || localAuthFailure) ? 3 : 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
