import { expect, test } from "bun:test";
import { createDomainScope, type Tearleads } from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useServerEventsBinding } from "./serverEventsBinding";
import { startServerEventsConnectionLoop } from "./serverEventsConnectionLoop";
import type {
  WsConnectFailureReason,
  WsDisconnectDetails,
} from "./serverEventsLog";
import { createFakeStore } from "./test/containerInterestHarness";
import { createRuntimeHarness } from "./test/organizationReadModelRealtimeHarness";

const DOC_ID = "71ed8e12-fd1d-41fe-9c75-6c3a45b653e3";
const ROOT_ID = "11111111-2222-4333-8444-555555555555";
const CHILD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

interface SentFrame {
  readonly containerIds?: string[];
  readonly declarationId?: string;
  readonly type?: string;
}

function createFakeSocket() {
  const sent: SentFrame[] = [];
  const socket = Object.assign(new EventTarget(), {
    close() {},
    readyState: WebSocket.OPEN,
    send(message: string) {
      sent.push(JSON.parse(message));
    },
  });
  return { sent, socket };
}

test("logs high-fidelity connect, incremental interest, hints, unrecognized frames, and disconnects", async () => {
  const logs: string[] = [];
  const sockets: Array<ReturnType<typeof createFakeSocket>> = [];
  const { setNodes, store } = createFakeStore([ROOT_ID]);
  let generation = 0;
  let connected = false;
  const tearleads = Object.assign(createRuntimeHarness().tearleads, {
    deviceFirst: {
      open: () => ({
        containerStore: store,
        reconciler: { enqueueContainer() {} },
      }),
    },
    domainScope: createDomainScope(),
    events: {
      beginConnectAttempt: () => 1,
      get connected() {
        return connected;
      },
      get connectionGeneration() {
        return generation;
      },
      endConnectAttempt() {},
      invalidateAccessState() {},
      pendingConnectAttempt: undefined,
      push() {},
      setConnected(next: boolean) {
        if (connected !== next) {
          connected = next;
          if (next) generation += 1;
        }
      },
    },
    openServerEventsSocket: () => {
      const next = createFakeSocket();
      sockets.push(next);
      return next.socket as unknown as WebSocket;
    },
    requestWebSocketTicket: () => Promise.resolve("ticket"),
    session: {
      captureSignIn: () => () => true,
      subscribe: () => () => {},
    },
  }) as unknown as Tearleads;
  Object.assign(tearleads.organizations, {
    memberships: {
      appliedRevision: () => undefined,
      refresh: () => Promise.resolve([]),
    },
  });

  const hook = renderHook(() =>
    useServerEventsBinding(
      tearleads,
      "wss://example.test",
      "token",
      (line) => logs.push(line),
      true,
      true,
    ),
  );

  try {
    await waitFor(() => expect(sockets).toHaveLength(1));
    const first = sockets[0];
    if (!first) throw new Error("Expected initial socket");

    await act(async () => {
      await Promise.resolve();
      first.socket.dispatchEvent(new Event("open"));
    });
    await waitFor(() =>
      expect(first.sent.some((f) => f.type === "known_containers")).toBe(true),
    );
    const initialDecl = first.sent.find((f) => f.type === "known_containers");
    if (!initialDecl) throw new Error("Expected initial declaration");

    const deliver = (raw: string) => {
      act(() => {
        first.socket.dispatchEvent(new MessageEvent("message", { data: raw }));
      });
    };

    deliver(
      JSON.stringify({
        type: "known_containers_ack",
        containerIds: [ROOT_ID],
        declarationId: initialDecl.declarationId,
      }),
    );

    // Trigger an incremental container addition and acknowledge it.
    act(() => {
      setNodes([ROOT_ID, CHILD_ID]);
    });
    const addDecl = first.sent.find((f) => f.type === "known_containers.add");
    if (!addDecl) throw new Error("Expected incremental add declaration");
    deliver(
      JSON.stringify({
        type: "known_containers_ack",
        containerIds: [CHILD_ID],
        declarationId: addDecl.declarationId,
      }),
    );

    deliver(
      JSON.stringify({
        type: "document_mutation_created",
        containerIds: [ROOT_ID],
        documentId: DOC_ID,
        eventType: "document.link",
      }),
    );
    deliver(
      JSON.stringify({
        type: "document_update_created",
        containerIds: [ROOT_ID],
        documentId: DOC_ID,
        updateIds: ["u-1"],
      }),
    );
    deliver("{invalid-json");

    act(() => {
      const closeEvent = Object.assign(new Event("close"), {
        code: 1006,
        wasClean: false,
      });
      first.socket.dispatchEvent(closeEvent);
    });

    expect(logs).toEqual([
      "WebSocket: connected containers=1 generation=1",
      "WebSocket: interest updated accepted=1 total=2",
      `WebSocket: document_mutation_created event=document.link document=${DOC_ID} container=${ROOT_ID}`,
      `WebSocket: document_update_created document=${DOC_ID} container=${ROOT_ID} updates=1`,
      "WebSocket: ignored unrecognized frame",
      "WebSocket: disconnected reason=closed code=1006 clean=false",
      expect.stringMatching(
        /^WebSocket: reconnect scheduled attempt=1 delayMs=\d+$/u,
      ),
    ]);
  } finally {
    hook.unmount();
  }
});

test("connection loop reports ticket failure, error, handshake timeout, and stop reasons", async () => {
  const failures: WsConnectFailureReason[] = [];
  const disconnects: Array<WsDisconnectDetails | undefined> = [];
  const reconnects: Array<{ attempt: number; delayMs: number }> = [];
  const timers: Array<() => void> = [];
  const watchdogs: Array<() => void> = [];
  let ticketPlan: "null" | "reject" | "throw-open" | "timeout" | "open" =
    "null";
  const openedSockets: Array<ReturnType<typeof createFakeSocket>> = [];

  const stop = startServerEventsConnectionLoop(
    {
      onAttemptFailed: (reason) => failures.push(reason),
      onDisconnect: (details) => disconnects.push(details),
      onMessage: () => undefined,
      onOpen: () => undefined,
      onReconnectScheduled: (info) => reconnects.push(info),
      openSocket: () => {
        if (ticketPlan === "throw-open") throw new Error("socket blocked");
        const created = createFakeSocket();
        openedSockets.push(created);
        return created.socket as unknown as WebSocket;
      },
      requestTicket: () => {
        if (ticketPlan === "null") return Promise.resolve(null);
        if (ticketPlan === "reject")
          return Promise.reject(new Error("network failed"));
        if (ticketPlan === "timeout")
          return new Promise<string | null>(() => {});
        return Promise.resolve("ticket");
      },
    },
    {
      clearTimer: () => undefined,
      clearWatchdog: () => undefined,
      random: () => 0.5,
      scheduleTimer: (cb) => {
        timers.push(cb);
        return timers.length;
      },
      scheduleWatchdog: (cb) => {
        watchdogs.push(cb);
        return watchdogs.length;
      },
    },
  );

  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };

  await flush();
  expect(failures).toEqual(["ticket-unavailable"]);
  expect(reconnects).toEqual([{ attempt: 1, delayMs: 500 }]);

  ticketPlan = "reject";
  timers.pop()?.();
  await flush();
  expect(failures).toEqual(["ticket-unavailable", "ticket-failed"]);

  ticketPlan = "throw-open";
  timers.pop()?.();
  await flush();
  expect(failures).toEqual([
    "ticket-unavailable",
    "ticket-failed",
    "open-failed",
  ]);

  ticketPlan = "timeout";
  timers.pop()?.();
  watchdogs.pop()?.();
  await flush();
  expect(failures).toEqual([
    "ticket-unavailable",
    "ticket-failed",
    "open-failed",
    "ticket-timeout",
  ]);

  ticketPlan = "open";
  timers.pop()?.();
  await flush();
  watchdogs.pop()?.();
  expect(disconnects).toEqual([{ reason: "handshake-timeout" }]);

  timers.pop()?.();
  await flush();
  openedSockets.at(-1)?.socket.dispatchEvent(new Event("error"));
  expect(disconnects).toEqual([
    { reason: "handshake-timeout" },
    { reason: "error" },
  ]);

  timers.pop()?.();
  await flush();
  openedSockets.at(-1)?.socket.dispatchEvent(new Event("open"));
  stop();
  expect(disconnects).toEqual([
    { reason: "handshake-timeout" },
    { reason: "error" },
    { reason: "stopped" },
  ]);
});
