import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { parseArgs } from "node:util";

import { decodedBase64, object, uuidPattern } from "./external-inbox-protocol.ts";
import { telegramLoopbackPort, telegramLoopbackRequest } from "./telegram-bot-api.ts";
import { telegramBodyLimit, telegramDeliveryPath, telegramRepliesPath } from "./telegram-protocol.ts";

const usage = `usage: ostrom telegram submit --url <loopback-url> --credential-file <path> < payload.json
       ostrom telegram replies --url <loopback-url> --credential-file <path>
       ostrom telegram ack <reply-id> --url <loopback-url> --credential-file <path>`;

interface TelegramCliIO {
  stdin?: Readable;
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
}

function readCredential(path: string): string {
  const uid = process.getuid?.();
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0 || (uid !== undefined && parent.uid !== uid)) {
    throw new Error("Telegram credential directory must be owner-only");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size < 43 || stat.size > 44
      || (uid !== undefined && stat.uid !== uid)) throw new Error("Invalid Telegram credential file");
    const bytes = Buffer.alloc(45);
    const token = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, null)).toString("utf8").replace(/\n$/, "");
    if (decodedBase64(token, "base64url", 32) === null) throw new Error("Invalid Telegram credential");
    return token;
  } finally {
    closeSync(fd);
  }
}

async function submissionBody(stdin: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > telegramBodyLimit) throw new Error("Telegram payload too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export async function runTelegramCli(argv: readonly string[], {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr,
}: TelegramCliIO = {}): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(`${usage}\n`);
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({
      args: [...argv], allowPositionals: true, options: { url: { type: "string" }, "credential-file": { type: "string" } },
    });
    const [command, id] = positionals;
    const ack = command === "ack" && positionals.length === 2 && id !== undefined && uuidPattern.test(id);
    if (values.url === undefined || values["credential-file"] === undefined
      || (!ack && !((command === "submit" || command === "replies") && positionals.length === 1))) {
      stderr.write(`${usage}\n`);
      return 2;
    }
    const port = telegramLoopbackPort(values.url);
    const credential = readCredential(values["credential-file"]);
    const body = command === "submit" ? await submissionBody(stdin) : undefined;
    const path = command === "submit" ? telegramDeliveryPath : ack ? `${telegramRepliesPath}/${id}/ack` : telegramRepliesPath;
    const response = await telegramLoopbackRequest({
      port, path, method: command === "replies" ? "GET" : "POST", body, authorization: `Bearer ${credential}`, deadlineMs: 8_000,
    });
    if (response.status !== (command === "submit" ? 202 : 200) || !object(response.body)) {
      stderr.write(`Telegram request refused (HTTP ${response.status})\n`);
      return 1;
    }
    stdout.write(`${JSON.stringify(response.body)}\n`);
    return 0;
  } catch {
    stderr.write("Telegram request failed\n");
    return 1;
  }
}
