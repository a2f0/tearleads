import { expect, test } from "bun:test";
import type {
  ContainerContentsStore,
  ContainerNode,
  Tearleads,
} from "@tearleads/client-sdk";
import type { UserSystemContainer } from "../../stores/systemContainers";
import {
  continuityContactsDefinition,
  openReadyContainerTree,
  resolveContinuityContactsSlot,
} from "./contactsContainer";

function createFakeSdk(liveHydrationStatus: () => "retired" | "ready") {
  let snapshotCalls = 0;
  const tree = {
    getSnapshot: () => {
      snapshotCalls += 1;
      return { nodes: [], ready: false };
    },
    refreshLocalContainers: async () => undefined,
    updateRuntime: () => undefined,
  };
  const runtime = {
    auth: {
      isAuthenticated: false,
      organizationId: null,
    },
    liveHydrationStatus,
  };
  const sdk = {
    containerContents: {
      openTree: () => tree,
      workflowRuntime: () => runtime,
    },
  } as unknown as Tearleads;
  return { getSnapshotCalls: () => snapshotCalls, runtime, sdk };
}

test("openReadyContainerTree rejects promptly when the captured scope retires while waiting for readiness", async () => {
  let retired = false;
  const { getSnapshotCalls, runtime, sdk } = createFakeSdk(() =>
    retired ? "retired" : "ready",
  );
  const scope = {
    assertCurrent() {
      if (retired) {
        throw new Error("The Continuity writer scope changed.");
      }
    },
    runtime: runtime as unknown as ReturnType<
      Tearleads["containerContents"]["workflowRuntime"]
    >,
    stillCurrent: () => !retired,
  };

  setTimeout(() => {
    retired = true;
  }, 20);

  const startedAt = Date.now();
  await expect(openReadyContainerTree(sdk, scope)).rejects.toThrow(
    "The Continuity writer scope changed.",
  );
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  const callsAfterReject = getSnapshotCalls();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(getSnapshotCalls()).toBe(callsAfterReject);
});

test("openReadyContainerTree rejects immediately when the abort signal fires while waiting for readiness", async () => {
  const { getSnapshotCalls, runtime, sdk } = createFakeSdk(() => "ready");
  const scope = {
    assertCurrent() {},
    runtime: runtime as unknown as ReturnType<
      Tearleads["containerContents"]["workflowRuntime"]
    >,
    stillCurrent: () => true,
  };
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort();
  }, 20);

  const startedAt = Date.now();
  let caught: unknown = null;
  try {
    await openReadyContainerTree(sdk, scope, controller.signal);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DOMException);
  expect((caught as DOMException).name).toBe("AbortError");
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  const callsAfterReject = getSnapshotCalls();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(getSnapshotCalls()).toBe(callsAfterReject);
});

const EARLIER = "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const CURRENT = "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const SEED_BACKED: UserSystemContainer = {
  icon: "theme:address-book",
  kind: "contacts",
  legacySystemSlots: [EARLIER],
  name: "Contacts",
  provisionedAtOrganizationCreation: false,
  systemSlot: CURRENT,
};

function contactsNode(
  systemSlot: UserSystemContainer["systemSlot"],
  status: ContainerNode["syncState"]["status"],
): ContainerNode {
  return {
    id: `contacts-${status}`,
    kind: "container",
    name: "Contacts",
    organizationId: "org-1",
    parentId: "root-1",
    // Only the status is read.
    syncState: { status } as ContainerNode["syncState"],
    systemSlot,
  };
}

/** The slot Continuity ensures Contacts on, and the copies it moved. */
async function continuitySlot(
  nodes: ContainerNode[],
  options: { readonly createQueued?: boolean } = {},
) {
  const moves: Array<[string, string]> = [];
  const tree: Pick<
    ContainerContentsStore,
    "getSnapshot" | "reslotLocalSystemContainer"
  > = {
    getSnapshot: () => ({ nodes, ready: true }),
    reslotLocalSystemContainer: async (id, slot) => {
      moves.push([id, slot]);
      const copy = nodes.find((node) => node.id === id);
      const taken = nodes.some(
        (node) => node.id !== id && node.systemSlot === slot,
      );
      return copy && !taken && !options.createQueued
        ? { ...copy, systemSlot: slot }
        : null;
    },
  };
  const slot = await resolveContinuityContactsSlot({
    allowLegacyPersonalContacts: true,
    contactsSystemContainer: SEED_BACKED,
    organizationId: "org-1",
    rootContainerId: "root-1",
    tree,
  });
  return { moves, slot };
}

test("Continuity moves a Contacts copy the device holds on its own to the current slot before ensuring it", async () => {
  // Ensuring it queues its upload, and no install uploads the earlier slot.
  expect(await continuitySlot([contactsNode(EARLIER, "local-only")])).toEqual({
    moves: [["contacts-local-only", CURRENT]],
    slot: CURRENT,
  });
});

test("Continuity uses the folder the tree holds, and the current slot when it holds none", async () => {
  // The account's folder on the earlier slot stays where it is.
  expect(await continuitySlot([contactsNode(EARLIER, "synced")])).toEqual({
    moves: [],
    slot: EARLIER,
  });
  expect(await continuitySlot([contactsNode(CURRENT, "local-only")])).toEqual({
    moves: [],
    slot: CURRENT,
  });
  expect(await continuitySlot([])).toEqual({ moves: [], slot: CURRENT });
  // A copy that cannot move is never ensured where it is.
  await expect(
    continuitySlot([contactsNode(EARLIER, "local-only")], {
      createQueued: true,
    }),
  ).rejects.toThrow("not ready to sync yet");
});

test("Continuity ensures the current-slot copy when the device holds one on each slot", async () => {
  // The earlier-slot copy cannot move beside it, and must not be the one
  // ensured: that would queue its upload on the earlier slot.
  const earlier = contactsNode(EARLIER, "local-only");
  const current = { ...contactsNode(CURRENT, "local-only"), id: "on-current" };
  expect(await continuitySlot([earlier, current])).toEqual({
    moves: [["contacts-local-only", CURRENT]],
    slot: CURRENT,
  });
});

/** A host that holds the signing key and, when enrolled, the epoch-1 key. */
function sdkWithKeys(input: {
  readonly enrolled: boolean;
  readonly isAuthenticated: boolean;
}): Tearleads {
  return {
    identity: {
      signingKeyPair: { signingPrivateKey: new Uint8Array(32).fill(7) },
    },
    runtime: {
      input: () => ({
        crypto: {
          userEncryptionSecretKeys: input.enrolled
            ? [new Uint8Array(32).fill(9)]
            : [],
        },
      }),
    },
    session: {
      containerId: "root-1",
      isAuthenticated: input.isAuthenticated,
      organizationId: null,
    },
  } as unknown as Tearleads;
}

test("a signed-in host without its epoch-1 key gets no Contacts slot", async () => {
  // The signing key alone gives the earlier slot, and signed in the folder
  // would be uploaded on it.
  await expect(
    continuityContactsDefinition(
      sdkWithKeys({ enrolled: false, isAuthenticated: true }),
    ),
  ).rejects.toThrow("enrolled user encryption key once signed in");

  // Before the account exists the earlier slot is the only one there is.
  const offline = await continuityContactsDefinition(
    sdkWithKeys({ enrolled: false, isAuthenticated: false }),
  );
  expect(offline.legacySystemSlots).toBeUndefined();
  const enrolled = await continuityContactsDefinition(
    sdkWithKeys({ enrolled: true, isAuthenticated: true }),
  );
  expect(enrolled.legacySystemSlots).toEqual([offline.systemSlot]);
  expect(enrolled.systemSlot).not.toBe(offline.systemSlot);
});
