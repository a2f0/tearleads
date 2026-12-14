import { expect, test } from "bun:test";
import type { WsServerMessage } from "@tearleads/validators/realtime";
import {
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
  const rejected = [
    `PRIVATE: WebSocket: connected containers=1 generation=1`,
    `WebSocket: connected containers=1 generation=1 title=PRIVATE`,
    `WebSocket: resync_required container=PRIVATE-NAME`,
    `WebSocket: shared_with_you user=${USER_ID} extra=leak`,
  ];

  for (const line of rejected) {
    expect(WEBSOCKET_TRACE_PATTERN.test(line)).toBe(false);
  }
});
