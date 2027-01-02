import { test } from "bun:test";
import {
  expectCopiedLines,
  linesFrom,
  wholeLines,
} from "../../../../test/helpers/systemMonitorReport";

test("report retains content-free seed and blob-bind trace lines and drops decorated ones", () => {
  const seed = "seed run=1 kind=continuity";
  const bindFailed =
    "blob bind failed document=71ed8e12-fd1d-41fe-9c75-6c3a45b653e3 blob=2f4f4c84-55d8-4a34-bc98-9c6b31f6d9e0 status=409 code=none carried=false action=stop";
  expectCopiedLines(
    [
      ...wholeLines("Activity: system-monitor.seed"),
      ...linesFrom(
        "Seed",
        `${seed} phase=started`,
        `${seed} phase=assets-loaded`,
        `${seed} expected-failure reason=refused-stale-bind`,
      ),
      ...linesFrom("Documents", bindFailed),
      ...linesFrom(
        "Seed",
        `${seed} result=failed reason=attachment-upload durationMs=18423`,
        `${seed} summary synced=24 purged=0 folders=4 shared=2 left=0 members=4 additions=14`,
      ),
    ],
    [
      "Seed: seed household-refrigerator.jpg uploading (1234 bytes)",
      `Documents: ${bindFailed} file=household-refrigerator.jpg`,
      `Seed: ${seed} result=failed reason=household-refrigerator durationMs=10`,
    ],
  );
});

test("report retains WebSocket lifecycle and resync telemetry while omitting per-document hints and leaks", () => {
  const container = "container=11111111-2222-4333-8444-555555555555";
  expectCopiedLines(
    wholeLines(
      "WebSocket: connected containers=12 generation=1",
      `WebSocket: resync_required ${container}`,
      "WebSocket: hints received=42 document_update_created=30 container_children_changed=12 documents=18 containers=3",
      "WebSocket: ignored unrecognized frames count=5",
      "WebSocket: disconnected reason=closed code=1006 clean=false",
      "WebSocket: connect failed reason=open-failed",
    ),
    [
      `WebSocket: document_update_created document=71ed8e12-fd1d-41fe-9c75-6c3a45b653e3 ${container} updates=2`,
      "WebSocket: resync_required container=PRIVATE-CONTAINER",
      "PRIVATE: WebSocket: connected containers=12 generation=1",
    ],
  );
});

test("report retains allowlisted host-connection boundary traces and omits decorated ones", () => {
  expectCopiedLines(
    wholeLines(
      "HostConnection: event=suspended",
      "HostConnection: event=resumed",
      "HostConnection: event=path-changed",
    ),
    [
      "HostConnection: event=path-changed ssid=PrivateHomeWifi",
      "HostConnection: event=unknown",
    ],
  );
});
