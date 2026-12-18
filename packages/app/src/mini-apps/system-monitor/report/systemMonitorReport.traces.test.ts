import { expect, test } from "bun:test";
import type { SystemStatusSnapshot } from "../../../shell/pane/status/useSystemStatusSnapshot";
import { formatSystemMonitorReport } from "./systemMonitorReport";

const CAPTURED_AT = "2026-12-06T17:44:06.141Z";

const STATUS: SystemStatusSnapshot = {
  events: [],
  id: "db-1",
  network: "online",
  peerUserId: null,
  publicKey: "fp-abc",
  session: "tok123...",
  sqliteWorker: "ready",
  userId: "user-1",
  ws: "connected",
};

function reportLogs(messages: ReadonlyArray<string>): string {
  return formatSystemMonitorReport({
    capturedAt: CAPTURED_AT,
    environment: [],
    logEntries: messages.map((message, index) => ({
      id: String(index + 1),
      level: "info",
      message,
      timestamp: 0,
    })),
    status: STATUS,
  });
}

test("report retains content-free seed and blob-bind trace lines and drops decorated ones", () => {
  const documentId = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
  const blobId = "2f4f4c84-55d8-4a34-bc98-9c6b31f6d9e0";
  const report = reportLogs([
    "Activity: system-monitor.seed",
    "Seed: seed run=1 kind=continuity phase=started",
    "Seed: seed run=1 kind=continuity phase=assets-loaded",
    "Seed: seed run=1 kind=continuity expected-failure reason=refused-stale-bind",
    `Documents: blob bind failed document=${documentId} blob=${blobId} status=409 code=none carried=false action=stop`,
    "Seed: seed run=1 kind=continuity result=failed reason=attachment-upload durationMs=18423",
    "Seed: seed run=1 kind=continuity summary synced=24 purged=0 folders=4 shared=2 left=0 members=4 additions=14",
    "Seed: seed household-refrigerator.jpg uploading (1234 bytes)",
    `Documents: blob bind failed document=${documentId} blob=${blobId} status=409 code=none carried=false action=stop file=household-refrigerator.jpg`,
    "Seed: seed run=1 kind=continuity result=failed reason=household-refrigerator durationMs=10",
  ]);

  expect(report).toContain("Activity: system-monitor.seed");
  expect(report).toContain("seed run=1 kind=continuity phase=started");
  expect(report).toContain("seed run=1 kind=continuity phase=assets-loaded");
  expect(report).toContain(
    "seed run=1 kind=continuity expected-failure reason=refused-stale-bind",
  );
  expect(report).toContain(
    `blob bind failed document=${documentId} blob=${blobId} status=409 code=none carried=false action=stop`,
  );
  expect(report).toContain(
    "seed run=1 kind=continuity result=failed reason=attachment-upload durationMs=18423",
  );
  expect(report).toContain(
    "seed run=1 kind=continuity summary synced=24 purged=0 folders=4 shared=2 left=0 members=4 additions=14",
  );
  expect(report).not.toContain("household-refrigerator");
  expect(report).toContain(
    "_Omitted 3 free-form log entries to protect decrypted customer data._",
  );
});

test("report retains WebSocket lifecycle and resync telemetry while omitting per-document hints and leaks", () => {
  const docId = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
  const containerId = "11111111-2222-4333-8444-555555555555";
  const resyncLine = `WebSocket: resync_required container=${containerId}`;
  const burstLine =
    "WebSocket: hints received=42 document_update_created=30 container_children_changed=12 documents=18 containers=3";
  const report = reportLogs([
    "WebSocket: connected containers=12 generation=1",
    resyncLine,
    burstLine,
    "WebSocket: ignored unrecognized frames count=5",
    "WebSocket: disconnected reason=closed code=1006 clean=false",
    "WebSocket: connect failed reason=open-failed",
    `WebSocket: document_update_created document=${docId} container=${containerId} updates=2`,
    "WebSocket: resync_required container=PRIVATE-CONTAINER",
    "PRIVATE: WebSocket: connected containers=12 generation=1",
  ]);

  expect(report).toContain("WebSocket: connected containers=12 generation=1");
  expect(report).toContain(resyncLine);
  expect(report).toContain(burstLine);
  expect(report).toContain("WebSocket: ignored unrecognized frames count=5");
  expect(report).toContain(
    "WebSocket: disconnected reason=closed code=1006 clean=false",
  );
  expect(report).toContain("WebSocket: connect failed reason=open-failed");
  expect(report).not.toContain(docId);
  expect(report).not.toContain("PRIVATE");
  expect(report).toContain(
    "_Omitted 3 free-form log entries to protect decrypted customer data._",
  );
});

test("report retains allowlisted host-connection boundary traces and omits decorated ones", () => {
  const report = reportLogs([
    "HostConnection: event=suspended",
    "HostConnection: event=resumed",
    "HostConnection: event=path-changed",
    "HostConnection: event=path-changed ssid=PrivateHomeWifi",
    "HostConnection: event=unknown",
  ]);

  expect(report).toContain("HostConnection: event=suspended");
  expect(report).toContain("HostConnection: event=resumed");
  expect(report).toContain("HostConnection: event=path-changed");
  expect(report).not.toContain("PrivateHomeWifi");
  expect(report).toContain(
    "_Omitted 2 free-form log entries to protect decrypted customer data._",
  );
});
