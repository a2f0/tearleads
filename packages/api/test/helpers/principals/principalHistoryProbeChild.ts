// A child process does not run the test preload, so it installs the opt-in
// ML-DSA stand-in itself to match the parent that signed its history.
import "@tearleads/crypto/fast-signatures-test-fixtures";
import { createSession } from "../../../src/middleware/session";
import { closeApiTestAdapters } from "../../cleanup";
import { startPrincipalHistoryHttpProbe } from "./principalHistoryHttpProbe";
import type { PrincipalHistoryProbeMessage } from "./principalHistoryProbeProcessTypes";

// This executable receives only a registered fixture's public identity. Its
// private signing/KEM keys and the history-generating objects stay in the parent.
const identityKey = "PRINCIPAL_HISTORY_PROBE_IDENTITY";
const identity: unknown = JSON.parse(process.env[identityKey] ?? "null");
if (
  !identity ||
  typeof identity !== "object" ||
  !("userId" in identity) ||
  typeof identity.userId !== "string" ||
  !("fingerprint" in identity) ||
  typeof identity.fingerprint !== "string"
) {
  throw new Error("Expected the registered probe identity");
}
// The parent initializes the shared database before starting this route process.
const { token } = await createSession({
  createdAt: Date.now(),
  userId: identity.userId,
  fingerprint: identity.fingerprint,
  twoFactorRequiredOrganizationIds: [],
  twoFactorVerified: false,
});
Bun.gc(true);
const initial = process.memoryUsage();
const server = startPrincipalHistoryHttpProbe();
function send(message: PrincipalHistoryProbeMessage) {
  if (!process.send) throw new Error("Expected a parent IPC channel");
  process.send(message);
}
send({ type: "ready", url: server.url.origin, token });

let serverStop: Promise<void> | undefined;
function stopServer() {
  serverStop ??= server.stop();
  return serverStop;
}

let shutdown: Promise<void> | undefined;
function close() {
  shutdown ??= (async () => {
    await stopServer();
    await closeApiTestAdapters();
  })();
  return shutdown;
}
// A timed-out or terminated parent must not leave a listening fixture server.
process.on("disconnect", () => {
  void close().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
});

let stopping = false;
process.on("message", (message: unknown) => {
  if ((message !== "stop" && message !== "snapshot") || stopping) return;
  stopping = true;
  void (async () => {
    if (message === "stop") await stopServer();
    // Let completed HTTP callbacks release their temporary buffers before GC.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeGc = process.memoryUsage();
    server.metrics.processFinalRssBytes = beforeGc.rss;
    server.metrics.processFinalHeapUsedBytes = beforeGc.heapUsed;
    Bun.gc(true);
    const retained = process.memoryUsage();
    send({
      type: "stopped",
      metrics: server.metrics,
      memory: {
        initialRssBytes: initial.rss,
        initialHeapUsedBytes: initial.heapUsed,
        retainedRssBytes: retained.rss,
        retainedHeapUsedBytes: retained.heapUsed,
      },
    });
    // Snapshot is terminal too: the parent kills the process rather than sending
    // another stop command, deliberately omitting graceful adapter shutdown.
    if (message === "snapshot") return;
    await close();
    process.disconnect?.();
  })().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
    process.disconnect?.();
  });
});
