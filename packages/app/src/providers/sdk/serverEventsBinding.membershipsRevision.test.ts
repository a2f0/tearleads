import { expect, test } from "bun:test";
import { createDomainScope, type Tearleads } from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useServerEventsBinding } from "./serverEventsBinding";
import { createFakeStore } from "./test/containerInterestHarness";
import { createRuntimeHarness } from "./test/organizationReadModelRealtimeHarness";

type RefreshOptions = { readonly currentRevision?: string | undefined };

/** The fields of a frame these tests read or build. */
interface Frame {
  readonly type?: unknown;
  readonly containerIds?: unknown;
  readonly declarationId?: unknown;
  readonly organizationMembershipsRevision?: unknown;
  readonly userId?: unknown;
}

function createSocket() {
  const sent: Frame[] = [];
  const socket = Object.assign(new EventTarget(), {
    close() {},
    readyState: WebSocket.OPEN,
    send(message: string) {
      sent.push(JSON.parse(message));
    },
  });
  return { sent, socket };
}

/** The binding against an SDK whose membership conduit records each refresh. */
function startBinding(heldRevision: string | undefined | Error) {
  const { sent, socket } = createSocket();
  const refreshes: Array<RefreshOptions | undefined> = [];
  let socketBound = false;
  const signInCurrent = () => true;
  const tearleads = Object.assign(createRuntimeHarness().tearleads, {
    deviceFirst: {
      open: () => ({ containerStore: createFakeStore(["root"]).store }),
    },
    domainScope: createDomainScope(),
    events: {
      beginConnectAttempt: () => 1,
      connected: false,
      connectionGeneration: 0,
      endConnectAttempt() {},
      invalidateAccessState() {},
      pendingConnectAttempt: null,
      push() {},
      setConnected() {},
    },
    openServerEventsSocket: () => {
      socketBound = true;
      return socket as unknown as WebSocket;
    },
    requestWebSocketTicket: async () => "ticket",
    session: {
      captureSignIn: () => signInCurrent,
      subscribe: () => () => undefined,
    },
  }) as unknown as Tearleads;
  Object.assign(tearleads.organizations, {
    memberships: {
      appliedRevision: () => {
        if (heldRevision instanceof Error) throw heldRevision;
        return heldRevision;
      },
      async refresh(options?: RefreshOptions) {
        refreshes.push(options);
        return [];
      },
    },
  });
  const log = () => undefined;
  const hook = renderHook(() =>
    useServerEventsBinding(
      tearleads,
      "wss://example.test",
      "token",
      log,
      true,
      true,
    ),
  );
  const receive = (frame: Frame): void => {
    act(() => {
      socket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    });
  };
  return {
    /** Opens the socket and returns the full declaration the binding sent. */
    async declare(): Promise<Frame> {
      await waitFor(() => expect(socketBound).toBe(true));
      await act(async () => {
        // The loop listens for the open event once the ticket settles.
        await Promise.resolve();
        socket.dispatchEvent(new Event("open"));
      });
      await waitFor(() =>
        expect(sent.map((frame) => frame.type)).toContain("known_containers"),
      );
      const declaration = sent.find(
        (frame) => frame.type === "known_containers",
      );
      if (!declaration) throw new Error("Expected a full declaration");
      return declaration;
    },
    receive,
    refreshes,
    stop: () => hook.unmount(),
  };
}

function acknowledgementOf(
  declaration: Frame,
  organizationMembershipsRevision?: unknown,
): Frame {
  return {
    type: "known_containers_ack",
    containerIds: declaration.containerIds,
    declarationId: declaration.declarationId,
    ...(organizationMembershipsRevision === undefined
      ? {}
      : { organizationMembershipsRevision }),
  };
}

test("the declaration names the held revision and the acknowledgement's revision reaches the refresh", async () => {
  const binding = startBinding("revision-held");
  try {
    const declaration = await binding.declare();
    expect(declaration.organizationMembershipsRevision).toBe("revision-held");

    binding.receive(acknowledgementOf(declaration, "revision-current"));
    // The SDK decides: it reads unless this names the list it holds.
    expect(binding.refreshes).toEqual([
      { currentRevision: "revision-current" },
    ]);
  } finally {
    binding.stop();
  }
});

test("an acknowledgement without a usable revision refreshes by reading", async () => {
  for (const revision of [undefined, "", "x".repeat(129), 7]) {
    const binding = startBinding("revision-held");
    try {
      const declaration = await binding.declare();
      binding.receive(acknowledgementOf(declaration, revision));
      expect(binding.refreshes).toEqual([undefined]);
    } finally {
      binding.stop();
    }
  }
});

test("a scope holding no list, or unable to say, still declares, with no revision", async () => {
  for (const held of [undefined, new Error("runtime not ready")]) {
    const binding = startBinding(held);
    try {
      const declaration = await binding.declare();
      expect("organizationMembershipsRevision" in declaration).toBe(false);
      binding.receive(acknowledgementOf(declaration));
      expect(binding.refreshes).toEqual([undefined]);
    } finally {
      binding.stop();
    }
  }
});

test("a membership hint always reads, before or after the acknowledgement", async () => {
  const binding = startBinding("revision-held");
  try {
    const declaration = await binding.declare();
    const hint = { type: "organization_memberships_changed", userId: "user" };
    // A change that committed after the server read the acknowledgement's
    // revision: its hint can precede the acknowledgement on the socket.
    binding.receive(hint);
    binding.receive(acknowledgementOf(declaration, "revision-held"));
    binding.receive(hint);
    binding.receive({ type: "shared_with_you", userId: "user" });
    expect(binding.refreshes).toEqual([
      undefined,
      { currentRevision: "revision-held" },
      undefined,
      undefined,
    ]);
  } finally {
    binding.stop();
  }
});
