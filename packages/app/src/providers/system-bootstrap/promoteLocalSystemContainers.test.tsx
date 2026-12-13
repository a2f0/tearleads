import { afterEach, expect, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  accountNode,
  contactsSpec,
  localNode,
  unnamedAccountNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import { planLocalContactsMigrations } from "./migrateLocalLegacyContacts";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";

afterEach(cleanup);

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * A signed-in install holding `localNodes`, whose listing of the account root
 * then shows `listedNodes`, or cannot be made ("unavailable").
 */
function renderPromotion(input: {
  readonly awaitingUserEncryptionKeys?: boolean;
  /** What the first listing resolves to, when a test holds it open. */
  readonly firstListing?: Promise<boolean>;
  readonly listedNodes: ContainerNode[] | "unavailable";
  readonly localNodes: ContainerNode[];
  readonly online?: boolean;
  /** A folder a listing brings during the move, which the copy folds into. */
  readonly foldsInto?: ContainerNode;
  /** Held open by a test: the move finishes once this resolves. */
  readonly moveGate?: Promise<void>;
  /** The copies the store will not move: their create is already queued. */
  readonly queuedCreates?: readonly string[];
  readonly spec: UserSystemContainer;
}) {
  let nodes = input.localNodes;
  const reslotLocalSystemContainer = mock(
    async (
      ...[id, slot]: Parameters<
        ContainerContentsStore["reslotLocalSystemContainer"]
      >
    ) => {
      await input.moveGate;
      const copy = nodes.find((node) => node.id === id);
      if (copy && input.foldsInto) {
        nodes = [input.foldsInto];
        return input.foldsInto;
      }
      if (
        !copy ||
        input.queuedCreates?.includes(id) ||
        nodes.some((node) => node.id !== id && node.systemSlot === slot)
      ) {
        return null;
      }
      const moved = { ...copy, systemSlot: slot };
      nodes = nodes.map((node) => (node.id === id ? moved : node));
      return moved;
    },
  );
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(input.localNodes[0] ?? null),
  );
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) => {
      if (input.firstListing && refreshRootLane.mock.calls.length === 1) {
        return input.firstListing;
      }
      if (input.listedNodes === "unavailable") return false;
      nodes = input.listedNodes;
      return true;
    },
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes, ready: true }),
    refreshRootLane,
    reslotLocalSystemContainer,
  } as unknown as ContainerContentsStore;
  // The same values on every render, as the provider passes them: a new
  // array or function each time would rerun the check on any re-render.
  const systemContainers = [input.spec];
  const logError = () => {};
  const { rerender } = renderHook(
    ({ online, rootId = "root-1" }: { online: boolean; rootId?: string }) =>
      usePromoteLocalSystemContainers({
        accountListingRetryMs: 30,
        allowLegacyPersonalContacts: true,
        awaitingUserEncryptionKeys: input.awaitingUserEncryptionKeys ?? false,
        currentOrganizationId: "org-1",
        currentRootContainerId: rootId,
        enabled: true,
        isAuthenticated: true,
        logError,
        online,
        snapshotNodes: input.localNodes,
        snapshotReady: true,
        store,
        systemContainers,
      }),
    {
      initialProps: { online: input.online ?? true } as {
        online: boolean;
        rootId?: string;
      },
    },
  );
  return {
    ensureSystemContainer,
    refreshRootLane,
    rerender,
    reslotLocalSystemContainer,
  };
}

/** The install listed the account and uploaded nothing. */
async function expectListedWithoutUpload(
  promotion: ReturnType<typeof renderPromotion>,
) {
  await waitFor(() =>
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1),
  );
  await flush();
  expect(promotion.refreshRootLane.mock.calls[0]).toEqual([
    { confirmRootChildListing: true, includeActiveRootChildLane: true },
  ]);
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
}

/** The install listed the account, which had none, and uploaded its copy. */
async function expectUploaded(
  promotion: ReturnType<typeof renderPromotion>,
  slot: UserSystemContainer["systemSlot"],
) {
  await waitFor(() =>
    expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(promotion.ensureSystemContainer.mock.calls[0]).toEqual([
    slot,
    "Contacts",
    { icon: "theme:address-book" },
  ]);
}

test("waits while user encryption keys are still hydrating instead of promoting offline v1 Contacts", async () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  const promotion = renderPromotion({
    awaitingUserEncryptionKeys: true,
    listedNodes: [localV1],
    localNodes: [localV1],
    spec: contactsSpec("seedBacked", "v1"),
  });

  await flush();
  expect(promotion.refreshRootLane).not.toHaveBeenCalled();
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
});

test("skips promoting offline local-only v1 Contacts once remote root refresh reveals synced v2 Contacts", async () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  await expectListedWithoutUpload(
    renderPromotion({
      listedNodes: [localV1, accountNode("remote-v2", V2_SLOT)],
      localNodes: [localV1],
      spec: contactsSpec(),
    }),
  );
});

test("does not upload a local-only v2 Contacts once the root listing shows the account's v1 Contacts", async () => {
  // A fresh sign-in can hold the current slot before it has listed the account.
  const localV2 = localNode("local-v2", V2_SLOT);
  await expectListedWithoutUpload(
    renderPromotion({
      listedNodes: [localV2, accountNode("account-v1", V1_SLOT)],
      localNodes: [localV2],
      spec: contactsSpec(),
    }),
  );
});

test("a paired install does not upload its Contacts while a listed folder has no name yet", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  await expectListedWithoutUpload(
    renderPromotion({
      listedNodes: [localV2, unnamedAccountNode("account-v1", V1_SLOT)],
      localNodes: [localV2],
      spec: contactsSpec("paired"),
    }),
  );
});

test("a first launch's earlier-slot Contacts moves to the current slot before it is uploaded", async () => {
  // Uploaded where it was made, it would sit beside the folder another
  // install uploads on the current slot: the API keeps one folder per slot.
  const localV1 = localNode("local-v1", V1_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV1],
    localNodes: [localV1],
    spec: contactsSpec(),
  });

  await expectUploaded(promotion, V2_SLOT);
  expect(promotion.reslotLocalSystemContainer.mock.calls).toEqual([
    ["local-v1", V2_SLOT],
  ]);
  // The move comes after the listing that showed the account has none, and
  // before the upload.
  expect(promotion.refreshRootLane.mock.invocationCallOrder[0]).toBeLessThan(
    promotion.reslotLocalSystemContainer.mock.invocationCallOrder[0] ?? 0,
  );
  expect(
    promotion.reslotLocalSystemContainer.mock.invocationCallOrder[0],
  ).toBeLessThan(
    promotion.ensureSystemContainer.mock.invocationCallOrder[0] ?? 0,
  );
});

test("an earlier-slot Contacts that cannot move is not uploaded", async () => {
  // Its create is already queued, so the server may know it on that slot.
  const localV1 = localNode("local-v1", V1_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV1],
    localNodes: [localV1],
    queuedCreates: ["local-v1"],
    spec: contactsSpec(),
  });

  await waitFor(() =>
    expect(promotion.reslotLocalSystemContainer).toHaveBeenCalledTimes(1),
  );
  await flush();
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
});

test("a copy that folded into the account's folder during the move is not uploaded", async () => {
  // Another install's folder arrived between the listing and the move.
  const localV1 = localNode("local-v1", V1_SLOT);
  const promotion = renderPromotion({
    foldsInto: accountNode("account-v2", V2_SLOT),
    listedNodes: [localV1],
    localNodes: [localV1],
    spec: contactsSpec(),
  });

  await waitFor(() =>
    expect(promotion.reslotLocalSystemContainer).toHaveBeenCalledTimes(1),
  );
  await flush();
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
});

test("asks again when the session's root changed while the copy was being moved", async () => {
  // The run for the new scope found this folder in flight and skipped it.
  const localV1 = localNode("local-v1", V1_SLOT);
  const moveGate = Promise.withResolvers<void>();
  const promotion = renderPromotion({
    listedNodes: [localV1],
    localNodes: [localV1],
    moveGate: moveGate.promise,
    spec: contactsSpec(),
  });
  await waitFor(() =>
    expect(promotion.reslotLocalSystemContainer).toHaveBeenCalledTimes(1),
  );

  promotion.rerender({ online: true, rootId: "adopted-root" });
  moveGate.resolve();

  // Not uploaded for the scope that is gone; asked again for the new one.
  await waitFor(() =>
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2),
  );
  await waitFor(() =>
    expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(promotion.ensureSystemContainer.mock.calls[0]?.[0]).toBe(V2_SLOT);
});

test("with a local copy on each slot, the current-slot copy is the one uploaded", async () => {
  // The earlier-slot copy stays put and drains once the other is the account's.
  const localV1 = localNode("local-v1", V1_SLOT);
  const localV2 = localNode("local-v2", V2_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV1, localV2],
    localNodes: [localV1, localV2],
    spec: contactsSpec(),
  });

  await expectUploaded(promotion, V2_SLOT);
  expect(promotion.reslotLocalSystemContainer.mock.calls).toEqual([
    ["local-v1", V2_SLOT],
  ]);
});

test("uploads a local-only v2 Contacts once the root listing confirms the account has none", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV2],
    localNodes: [localV2],
    spec: contactsSpec(),
  });
  await expectUploaded(promotion, V2_SLOT);
  expect(promotion.reslotLocalSystemContainer).not.toHaveBeenCalled();
});

test("defers promoting local-only Contacts while offline or when root refresh cannot list", async () => {
  for (const slot of [V1_SLOT, V2_SLOT]) {
    const promotion = renderPromotion({
      listedNodes: "unavailable",
      localNodes: [localNode("local", slot)],
      online: false,
      spec: contactsSpec(),
    });

    await flush();
    expect(promotion.refreshRootLane).not.toHaveBeenCalled();
    expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();

    promotion.rerender({ online: true });
    await waitFor(() =>
      expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1),
    );
    await flush();
    expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
    cleanup();
  }
});

test("asks the account again after a listing that could not answer, and uploads once it can", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  const promotion = renderPromotion({
    listedNodes: "unavailable",
    localNodes: [localV2],
    spec: contactsSpec(),
  });
  await waitFor(() =>
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1),
  );
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();

  // Nothing in the tree changed; only the pause brings the next attempt.
  promotion.refreshRootLane.mockImplementation(async () => true);
  await waitFor(() =>
    expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});

test("asks again after a listing that was refused outright", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  const promotion = renderPromotion({
    firstListing: Promise.reject(new Error("listing refused")),
    listedNodes: [localV2],
    localNodes: [localV2],
    spec: contactsSpec(),
  });

  await waitFor(() =>
    expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});

test("each unanswered listing doubles the pause before the next", async () => {
  const asked: number[] = [];
  const promotion = renderPromotion({
    listedNodes: "unavailable",
    localNodes: [localNode("local-v2", V2_SLOT)],
    spec: contactsSpec(),
  });
  promotion.refreshRootLane.mockImplementation(async () => {
    asked.push(performance.now());
    return false;
  });

  await waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(4), {
    timeout: 2_000,
  });
  const pauses = asked.slice(1, 4).map((at, index) => at - (asked[index] ?? 0));
  // From the hook's shortened 30 ms: 30, 60, 120. A timer can run late,
  // never early, so each pause is at least its length.
  expect(pauses[0]).toBeGreaterThanOrEqual(28);
  expect(pauses[1]).toBeGreaterThanOrEqual(58);
  expect(pauses[2]).toBeGreaterThanOrEqual(118);
});

test("asks again when the session's root changed while the listing was in flight", async () => {
  // Root adoption at sign-in: the run for the new scope finds this slot in
  // flight and skips it, so the pause is all that promotes it afterwards.
  const localV2 = localNode("local-v2", V2_SLOT);
  const listing = Promise.withResolvers<boolean>();
  const promotion = renderPromotion({
    firstListing: listing.promise,
    listedNodes: [localV2],
    localNodes: [localV2],
    spec: contactsSpec(),
  });
  await waitFor(() =>
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1),
  );

  promotion.rerender({ online: true, rootId: "adopted-root" });
  listing.resolve(true);

  await waitFor(() =>
    expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});

function plannedDrain(
  spec: UserSystemContainer,
  nodes: ContainerNode[],
): string[] | null {
  const plan = planLocalContactsMigrations({
    allowLegacyPersonalContacts: true,
    currentOrganizationId: "org-1",
    currentRootContainerId: "root-1",
    snapshotNodes: nodes,
    systemContainers: [spec],
  });
  return (
    plan && [plan.activeNode.id, ...plan.supersededNodes.map((node) => node.id)]
  );
}

test("a local-only Contacts copy on another slot than the account's folder drains into it", () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  const localV2 = localNode("local-v2", V2_SLOT);
  const accountV1 = accountNode("account-v1", V1_SLOT);
  const accountV2 = accountNode("account-v2", V2_SLOT);

  // A first launch's earlier-slot copy beside the account's current folder.
  expect(plannedDrain(contactsSpec(), [accountV2, localV1])).toEqual([
    "account-v2",
    "local-v1",
  ]);
  // A fresh sign-in's current-slot copy beside the account's earlier folder.
  expect(plannedDrain(contactsSpec(), [accountV1, localV2])).toEqual([
    "account-v1",
    "local-v2",
  ]);
  // A paired install derives v2 alone and knows the v1 folder by its name.
  expect(plannedDrain(contactsSpec("paired"), [accountV1, localV2])).toEqual([
    "account-v1",
    "local-v2",
  ]);
  // A copy on the folder's own slot is its twin, which the SDK folds.
  expect(
    plannedDrain(contactsSpec(), [accountV2, localNode("twin", V2_SLOT)]),
  ).toEqual(["account-v2"]);
});

test("nothing drains until the device holds the account's Contacts folder", () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  const localV2 = localNode("local-v2", V2_SLOT);

  expect(plannedDrain(contactsSpec(), [localV1, localV2])).toBeNull();
  // A paired install cannot yet tell a listed, unnamed folder from Contacts.
  expect(
    plannedDrain(contactsSpec("paired"), [
      unnamedAccountNode("account-v1", V1_SLOT),
      localV2,
    ]),
  ).toBeNull();
});
