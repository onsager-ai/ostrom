import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { externalDecisionDigest, externalChoices, object, trialHost } from "./external-inbox-protocol.ts";
import {
  createExternalInboxTrial, pollRequest, resolveTrialDecision, submission, trialRpc,
} from "./external-inbox-trial.ts";
import type { Decision } from "./types.ts";

async function main() {
  const { values } = parseArgs({ options: { host: { type: "string" }, "mock-host": { type: "string" } } });
  const host = values.host ?? trialHost;
  const mockHost = values["mock-host"] ?? trialHost;
  if (host !== trialHost || mockHost !== trialHost) throw new Error("Trial listeners require 127.0.0.1");
  if (!process.stdin.isTTY) throw new Error("The trial requires an interactive owner terminal");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-inbox-"));
  const trial = await createExternalInboxTrial({ directory, host, mockHost });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGTERM", abort);
  terminal.on("SIGINT", abort);
  let exerciseComplete = false;
  try {
    console.log(`Trial database ${trial.dbPath}\nA2A RPC ${trial.bridge.url}\nMock Card ${trial.mock.cardUrl}`);
    while (true) {
      const command = (await terminal.question("Type submit to start an exercise or quit to stop. ", { signal: stop.signal })).trim();
      if (command === "quit") {
        if (!exerciseComplete) throw new Error("No trial exercise completed");
        break;
      }
      if (command !== "submit") throw new Error("Unknown trial command");
      const rpc = (request: unknown) => trialRpc(trial.bridge.url, request, trial.audience, trial.caller);
      const sent = await rpc(submission(randomUUID()));
      const task = sent["task"];
      if (!object(task) || typeof task["id"] !== "string") throw new Error("Missing trial task ID");
      console.log(JSON.stringify(await rpc(pollRequest(randomUUID(), task["id"]))));
      const cards = await trial.owner.client.request<Decision[]>("GET", "/v1/decisions?status=pending");
      const card = cards[0];
      const digest = externalDecisionDigest(card?.evidence);
      if (cards.length !== 1 || card === undefined || digest === null) throw new Error("Expected one pending external action card");
      console.log(JSON.stringify({
        title: card.title, requestedBy: card.requestedBy, authority: card.authority, evidence: card.evidence, options: card.options,
      }, null, 2));
      const input = (await terminal.question("Type approve, reject, or quarantine_drop to confirm this exact action. ", { signal: stop.signal })).trim();
      const choice = externalChoices.find((value) => input === value);
      if (choice === undefined) throw new Error("No valid owner confirmation supplied");
      await resolveTrialDecision(trial.owner.client, card.id, choice, digest);
      const completed = await rpc(pollRequest(randomUUID(), task["id"]));
      const status = completed["status"];
      if (!object(status) || status["state"] !== "TASK_STATE_COMPLETED") throw new Error("Trial task did not complete");
      console.log(JSON.stringify(completed));
      exerciseComplete = true;
    }
  } finally {
    process.off("SIGTERM", abort);
    terminal.close();
    await trial.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "External-Agent Inbox trial failed");
  process.exitCode = 1;
});
