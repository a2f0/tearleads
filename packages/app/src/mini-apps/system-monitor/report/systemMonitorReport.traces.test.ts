import { expect, test } from "bun:test";
import type { PaneLogEntry } from "../../../shell/pane/log/PaneLog";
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

function logEntry(id: number, message: string): PaneLogEntry {
  return { id: String(id), level: "info", message, timestamp: 0 };
}

test("report retains content-free seed and blob-bind trace lines and drops decorated ones", () => {
  const documentId = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
  const blobId = "2f4f4c84-55d8-4a34-bc98-9c6b31f6d9e0";
  const report = formatSystemMonitorReport({
    capturedAt: CAPTURED_AT,
    environment: [],
    logEntries: [
      logEntry(1, "Activity: system-monitor.seed"),
      logEntry(2, "Seed: seed run=1 kind=continuity phase=started"),
      logEntry(3, "Seed: seed run=1 kind=continuity phase=assets-loaded"),
      logEntry(
        4,
        "Seed: seed run=1 kind=continuity expected-failure reason=refused-stale-bind",
      ),
      logEntry(
        5,
        `Documents: blob bind failed document=${documentId} blob=${blobId} status=409 code=none carried=false action=stop`,
      ),
      logEntry(
        6,
        "Seed: seed run=1 kind=continuity result=failed reason=attachment-upload durationMs=18423",
      ),
      logEntry(
        7,
        "Seed: seed run=1 kind=continuity summary synced=24 purged=0 folders=4 shared=2 left=0 members=4 additions=14",
      ),
      logEntry(
        8,
        "Seed: seed household-refrigerator.jpg uploading (1234 bytes)",
      ),
      logEntry(
        9,
        `Documents: blob bind failed document=${documentId} blob=${blobId} status=409 code=none carried=false action=stop file=household-refrigerator.jpg`,
      ),
      logEntry(
        10,
        "Seed: seed run=1 kind=continuity result=failed reason=household-refrigerator durationMs=10",
      ),
    ],
    status: STATUS,
  });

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
