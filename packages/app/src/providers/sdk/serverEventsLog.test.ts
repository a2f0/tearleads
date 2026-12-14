import { expect, test } from "bun:test";
import type { WsServerMessage } from "@tearleads/validators/realtime";
import {
  createWsEventLogBatcher,
  formatWsConnectedLog,
  formatWsConnectFailedLog,
  formatWsDisconnectedLog,
  formatWsInterestUpdatedLog,
  formatWsReconnectScheduledLog,
  formatWsServerMessageLog,
  WEBSOCKET_TRACE_PATTERN,
  WS_INTEREST_TIMEOUT_LOG,
  WS_MEMBERSHIPS_UNAVAILABLE_LOG,
  WS_UNRECOGNIZED_FRAME_LOG,
} from "./serverEventsLog";

const DOC_ID = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
const CONTAINER_A = "11111111-2222-4333-8444-555555555555";
const CONTAINER_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORG_ID = "22222222-3333-4444-8555-666666666666";
const USER_ID = "33333333-4444-4555-8666-777777777777";

test("lifecycle log formatters emit high-fidelity clipboard-safe lines", () => {
  const lines = [
    formatWsConnectedLog({
      acceptedCount: 12,
      generation: 1,
      reconnecting: false,
      refusedCount: 0,
    }),
    formatWsConnectedLog({
      acceptedCount: 10,
      generation: 3,
      reconnecting: true,
      refusedCount: 2,
    }),
    formatWsInterestUpdatedLog({
      acceptedCount: 1,
      refusedCount: 0,
      totalCount: 13,
    }),
    formatWsInterestUpdatedLog({
      acceptedCount: 0,
      refusedCount: 1,
      totalCount: 12,
    }),
    formatWsDisconnectedLog({ clean: false, code: 1006, reason: "closed" }),
    formatWsDisconnectedLog({ reason: "closed" }),
    formatWsDisconnectedLog({ reason: "error" }),
    formatWsDisconnectedLog({ reason: "handshake-timeout" }),
    formatWsDisconnectedLog({ reason: "stopped" }),
    formatWsConnectFailedLog("ticket-unavailable"),
    formatWsConnectFailedLog("ticket-failed"),
    formatWsConnectFailedLog("ticket-timeout"),
    formatWsConnectFailedLog("open-failed"),
    formatWsReconnectScheduledLog({ attempt: 2, delayMs: 1024 }),
    WS_INTEREST_TIMEOUT_LOG,
    WS_MEMBERSHIPS_UNAVAILABLE_LOG,
    WS_UNRECOGNIZED_FRAME_LOG,
  ];

  expect(lines).toEqual([
    "WebSocket: connected containers=12 generation=1",
    "WebSocket: reconnected containers=10 generation=3 refused=2",
    "WebSocket: interest updated accepted=1 total=13",
    "WebSocket: interest updated accepted=0 total=12 refused=1",
    "WebSocket: disconnected reason=closed code=1006 clean=false",
    "WebSocket: disconnected reason=closed",
    "WebSocket: disconnected reason=error",
    "WebSocket: disconnected reason=handshake-timeout",
    "WebSocket: disconnected reason=stopped",
    "WebSocket: connect failed reason=ticket-unavailable",
    "WebSocket: connect failed reason=ticket-failed",
    "WebSocket: connect failed reason=ticket-timeout",
    "WebSocket: connect failed reason=open-failed",
    "WebSocket: reconnect scheduled attempt=2 delayMs=1024",
    "WebSocket: interest acknowledgement timed out",
    "WebSocket: organization memberships unavailable",
    "WebSocket: ignored unrecognized frame",
  ]);
  for (const line of lines) {
    expect(WEBSOCKET_TRACE_PATTERN.test(line)).toBe(true);
  }
});

test("every server message variant formats with meaningful identifiers and keeps high-volume hints out of the clipboard pattern", () => {
  const cases: ReadonlyArray<
    readonly [WsServerMessage, string | null, boolean]
  > = [
    [
      {
        type: "known_containers_ack",
        containerIds: [CONTAINER_A],
        declarationId: "d-1",
      },
      null,
      false,
    ],
    [
      {
        type: "known_organizations_ack",
        authorized: true,
        declarationId: "d-2",
        organizationId: ORG_ID,
      },
      `WebSocket: known_organizations_ack organization=${ORG_ID} authorized=true`,
      true,
    ],
    [
      {
        type: "known_organizations_ack",
        authorized: false,
        declarationId: "d-3",
        organizationId: null,
      },
      "WebSocket: known_organizations_ack organization=none authorized=false",
      true,
    ],
    [
      { type: "resync_required", containerIds: [CONTAINER_A, CONTAINER_B] },
      `WebSocket: resync_required containers=2 first=${CONTAINER_A}`,
      true,
    ],
    [
      {
        type: "organization_read_model_changed",
        cursor: "opaque-cursor",
        organizationId: ORG_ID,
      },
      `WebSocket: organization_read_model_changed organization=${ORG_ID}`,
      true,
    ],
    [
      {
        type: "organization_read_model_access_revoked",
        organizationId: ORG_ID,
      },
      `WebSocket: organization_read_model_access_revoked organization=${ORG_ID}`,
      true,
    ],
    [
      { type: "shared_with_you", userId: USER_ID },
      `WebSocket: shared_with_you user=${USER_ID}`,
      true,
    ],
    [
      { type: "organization_memberships_changed", userId: USER_ID },
      `WebSocket: organization_memberships_changed user=${USER_ID}`,
      true,
    ],
    [
      {
        type: "document_update_created",
        containerIds: [CONTAINER_A],
        documentId: DOC_ID,
        updateIds: ["u-1", "u-2"],
      },
      `WebSocket: document_update_created document=${DOC_ID} container=${CONTAINER_A} updates=2`,
      false,
    ],
    [
      {
        type: "document_update_created",
        containerIds: [],
        documentId: DOC_ID,
      },
      `WebSocket: document_update_created document=${DOC_ID} containers=0`,
      false,
    ],
    [
      {
        type: "document_mutation_created",
        containerIds: [CONTAINER_A],
        documentId: DOC_ID,
        eventType: "document.link",
      },
      `WebSocket: document_mutation_created event=document.link document=${DOC_ID} container=${CONTAINER_A}`,
      false,
    ],
    [
      {
        type: "container_mutation_created",
        containerId: CONTAINER_A,
        eventType: "container.move",
        parentId: CONTAINER_B,
        previousParentId: null,
        updatedAt: "2026-12-14T10:00:00.000Z",
      },
      `WebSocket: container_mutation_created event=container.move container=${CONTAINER_A} parent=${CONTAINER_B} previousParent=root`,
      false,
    ],
    [
      { type: "container_children_changed", containerIds: [CONTAINER_A] },
      `WebSocket: container_children_changed container=${CONTAINER_A}`,
      false,
    ],
    [
      {
        type: "container_path_changed",
        containerIds: [CONTAINER_A, CONTAINER_B],
      },
      `WebSocket: container_path_changed containers=2 first=${CONTAINER_A}`,
      false,
    ],
    [
      {
        type: "user_registered",
        fingerprint: "secret-fp",
        userId: USER_ID,
      },
      `WebSocket: user_registered user=${USER_ID}`,
      false,
    ],
  ];

  for (const [message, expected, inReport] of cases) {
    const formatted = formatWsServerMessageLog(message);
    expect(formatted).toBe(expected);
    if (formatted !== null) {
      expect(WEBSOCKET_TRACE_PATTERN.test(formatted)).toBe(inReport);
    }
  }
});

test("WEBSOCKET_TRACE_PATTERN rejects non-UUID ids, extra text, and prefixed lines", () => {
  expect(
    [
      "PRIVATE: WebSocket: connected containers=1 generation=1",
      "WebSocket: connected containers=1 generation=1 title=PRIVATE",
      "WebSocket: resync_required container=PRIVATE-NAME",
      `WebSocket: shared_with_you user=${USER_ID} extra=leak`,
      "WebSocket: hints received=3 unknown_type=3",
      "WebSocket: hints received=3 document_update_created=3 title=PRIVATE",
      "WebSocket: ignored unrecognized frames count=2 extra=leak",
    ].filter((line) => WEBSOCKET_TRACE_PATTERN.test(line)),
  ).toEqual([]);
});

test("event log batcher logs lone hints immediately, coalesces sustained bursts, and leaves control frames unbatched", () => {
  const logs: string[] = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const batcher = createWsEventLogBatcher((line) => logs.push(line), {
    clearTimer: (id) => {
      timers.delete(Number(id));
    },
    scheduleTimer: (cb) => {
      const id = nextTimerId++;
      timers.set(id, cb);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    windowMs: 1_000,
  });

  const fireNextWindow = () => {
    const first = timers.entries().next().value;
    if (!first) throw new Error("Expected active batch timer");
    timers.delete(first[0]);
    first[1]();
  };

  // First hint while idle logs verbatim immediately and opens the burst window.
  batcher.recordMessage({
    type: "document_update_created",
    containerIds: [CONTAINER_A],
    documentId: DOC_ID,
    updateIds: ["u-1"],
  });
  expect(logs).toEqual([
    `WebSocket: document_update_created document=${DOC_ID} container=${CONTAINER_A} updates=1`,
  ]);

  // Low-volume control frames bypass the burst buffer immediately.
  batcher.recordMessage({
    type: "resync_required",
    containerIds: [CONTAINER_A],
  });
  expect(logs).toHaveLength(2);
  expect(logs[1]).toBe(`WebSocket: resync_required container=${CONTAINER_A}`);

  // Burst of hints and unrecognized frames within the window produces zero immediate writes.
  for (let i = 0; i < 12; i += 1) {
    batcher.recordMessage({
      type: "document_update_created",
      containerIds: [CONTAINER_A],
      documentId: i < 4 ? DOC_ID : CONTAINER_B,
      updateIds: ["u-1"],
    });
  }
  batcher.recordMessage({
    type: "container_children_changed",
    containerIds: [CONTAINER_A, CONTAINER_B],
  });
  batcher.recordUnrecognized();
  batcher.recordUnrecognized();
  expect(logs).toHaveLength(2);

  // Window elapses: emits one bounded hint summary and one unrecognized count, staying throttled.
  fireNextWindow();
  expect(logs.slice(2)).toEqual([
    "WebSocket: hints received=13 document_update_created=12 container_children_changed=1 documents=2 containers=2",
    "WebSocket: ignored unrecognized frames count=2",
  ]);
  expect(WEBSOCKET_TRACE_PATTERN.test(logs[2] ?? "")).toBe(true);
  expect(WEBSOCKET_TRACE_PATTERN.test(logs[3] ?? "")).toBe(true);

  // Quiet trailing window returns to idle without emitting extra lines.
  fireNextWindow();
  expect(logs).toHaveLength(4);
  expect(timers.size).toBe(0);

  // A lone trailing hint inside a window flushes verbatim on flush(), and dispose() cancels timers silently.
  batcher.recordUnrecognized();
  batcher.recordMessage({
    type: "container_path_changed",
    containerIds: [CONTAINER_B],
  });
  batcher.flush();
  expect(logs.slice(4)).toEqual([
    WS_UNRECOGNIZED_FRAME_LOG,
    `WebSocket: container_path_changed container=${CONTAINER_B}`,
  ]);

  batcher.recordUnrecognized();
  batcher.recordUnrecognized();
  batcher.dispose();
  expect(timers.size).toBe(0);
  expect(logs).toHaveLength(7);
});
