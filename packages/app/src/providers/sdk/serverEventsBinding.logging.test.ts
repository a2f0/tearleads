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
const REFUSED_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const EXTRA_REFUSED_ID = "cccccccc-dddd-4eee-8fff-000000000000";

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

function mountLoggingBinding(initialContainerIds: string[]) {
  const logs: string[] = [];
  const sockets: Array<ReturnType<typeof createFakeSocket>> = [];
  const { setNodes, store } = createFakeStore(initialContainerIds);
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
  return { hook, logs, setNodes, sockets };
}

async function withLoggingBinding(
  initialContainerIds: string[],
  run: (ctx: {
    readonly ackLatest: (
      declarationType: "known_containers" | "known_containers.add",
      acceptedIds: readonly string[],
    ) => void;
    readonly closeSocket: (details?: {
      code: number;
      wasClean: boolean;
    }) => void;
    readonly deliver: (raw: string) => void;
    readonly deliverJson: (frame: Record<string, unknown>) => void;
    readonly logs: string[];
    readonly setNodes: (ids: string[]) => void;
  }) => void,
): Promise<void> {
  const { hook, logs, setNodes, sockets } =
    mountLoggingBinding(initialContainerIds);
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
    const deliver = (raw: string) => {
      act(() => {
        first.socket.dispatchEvent(new MessageEvent("message", { data: raw }));
      });
    };
    const deliverJson = (frame: Record<string, unknown>) =>
      deliver(JSON.stringify(frame));
    const ackLatest = (
      declarationType: "known_containers" | "known_containers.add",
      acceptedIds: readonly string[],
    ) => {
      const decl = first.sent.findLast((f) => f.type === declarationType);
      if (!decl) throw new Error(`Expected ${declarationType} declaration`);
      deliverJson({
        type: "known_containers_ack",
        containerIds: [...acceptedIds],
        declarationId: decl.declarationId,
      });
    };
    const closeSocket = (details?: { code: number; wasClean: boolean }) => {
      act(() => {
        const event = details
          ? Object.assign(new Event("close"), details)
          : new Event("close");
        first.socket.dispatchEvent(event);
      });
    };
    run({ ackLatest, closeSocket, deliver, deliverJson, logs, setNodes });
  } finally {
    hook.unmount();
  }
}

test("logs high-fidelity connect, incremental interest, hints, unrecognized frames, and disconnects", async () => {
  await withLoggingBinding(
    [ROOT_ID],
    ({ ackLatest, closeSocket, deliver, deliverJson, logs, setNodes }) => {
      ackLatest("known_containers", [ROOT_ID]);
      act(() => setNodes([ROOT_ID, CHILD_ID]));
      ackLatest("known_containers.add", [CHILD_ID]);
      deliverJson({
        type: "document_mutation_created",
        containerIds: [ROOT_ID],
        documentId: DOC_ID,
        eventType: "document.link",
      });
      deliverJson({
        type: "document_update_created",
        containerIds: [ROOT_ID],
        documentId: DOC_ID,
        updateIds: ["u-1"],
      });
      deliver("{invalid-json");
      closeSocket({ code: 1006, wasClean: false });

      expect(logs.slice(0, -1)).toEqual([
        "WebSocket: connected containers=1 generation=1",
        "WebSocket: interest updated accepted=1 total=2",
        `WebSocket: document_mutation_created event=document.link document=${DOC_ID} container=${ROOT_ID}`,
        `WebSocket: document_update_created document=${DOC_ID} container=${ROOT_ID} updates=1`,
        "WebSocket: ignored unrecognized frame",
        "WebSocket: disconnected reason=closed code=1006 clean=false",
      ]);
      expect(logs.at(-1)).toMatch(
        /^WebSocket: reconnect scheduled attempt=1 delayMs=\d+$/u,
      );
    },
  );
});

test("logs refused container counts on initial and incremental acknowledgements and coalesces hint bursts on disconnect", async () => {
  await withLoggingBinding(
    [ROOT_ID, REFUSED_ID],
    ({ ackLatest, closeSocket, deliverJson, logs, setNodes }) => {
      // Server omits REFUSED_ID from the initial acknowledgement.
      ackLatest("known_containers", [ROOT_ID]);
      // Add two new containers (REFUSED_ID is also re-declared since the initial ack refused it);
      // server accepts only CHILD_ID, refusing both REFUSED_ID and EXTRA_REFUSED_ID.
      act(() => setNodes([ROOT_ID, REFUSED_ID, CHILD_ID, EXTRA_REFUSED_ID]));
      ackLatest("known_containers.add", [CHILD_ID]);
      // Deliver a burst of 4 hints within the active window: first logs verbatim, next 3 coalesce.
      for (let i = 0; i < 4; i += 1) {
        deliverJson({
          type: "document_update_created",
          containerIds: [ROOT_ID],
          documentId: DOC_ID,
          updateIds: [`u-${i}`],
        });
      }
      closeSocket();

      expect(logs.slice(0, 5)).toEqual([
        "WebSocket: connected containers=1 generation=1 refused=1",
        "WebSocket: interest updated accepted=1 total=2 refused=2",
        `WebSocket: document_update_created document=${DOC_ID} container=${ROOT_ID} updates=1`,
        "WebSocket: hints received=3 document_update_created=3 documents=1 containers=1",
        "WebSocket: disconnected reason=closed",
      ]);
      expect(logs).toHaveLength(6);
      expect(logs[5]).toMatch(
        /^WebSocket: reconnect scheduled attempt=1 delayMs=\d+$/u,
      );
    },
  );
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
