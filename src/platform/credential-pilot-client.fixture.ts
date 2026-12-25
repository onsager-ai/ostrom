// Untrusted synthetic client. Only the test IPC channel carries a disposable
// key. The client deliberately passes a copy to its child after its first call.
import { fork } from "node:child_process";
import { tmpdir } from "node:os";

if (!process.send) throw new Error("Expected fixture IPC");
const child = process.argv[2] === "child" ? null : fork(new URL(import.meta.url), ["child"], {
  env: { TMPDIR: tmpdir() }, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
});
let key = "";
child?.on("message", request => process.send!(request));
child?.on("exit", () => process.exit(0));
process.on("disconnect", () => {
  if (child?.connected) child.disconnect();
  else process.exit(0);
});
process.on("message", (msg: { target: "client" | "child"; key?: string; name: string; args: Record<string, unknown> }) => {
  if (msg.key !== undefined) key = msg.key;
  if (child && msg.target === "child") {
    child.send(msg.name === "copy" ? { ...msg, key, name: "whoami" } : msg);
    return;
  }
  process.send!({ key, name: msg.name, args: msg.args });
});
