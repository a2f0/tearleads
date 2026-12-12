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
import { findSupersededLocalContactsNodes } from "./migrateLocalLegacyContacts";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";

afterEach(cleanup);

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * A signed-in install holding `localNodes`, whose listing of the account root
 * then shows `listedNodes`, or cannot be made ("unavailable").
 */
function renderPromotion(input: {
  readonly awaitingUserEncryptionKeys?: boolean;
  readonly listedNodes: ContainerNode[] | "unavailable";
  readonly localNodes: ContainerNode[];
  readonly online?: boolean;
  readonly spec: UserSystemContainer;
}) {
  let nodes = input.localNodes;
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(input.localNodes[0] ?? null),
  );
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) => {
      if (input.listedNodes === "unavailable") return false;
      nodes = input.listedNodes;
      return true;
    },
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes, ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;
  const { rerender } = renderHook(
    ({ online }: { online: boolean }) =>
      usePromoteLocalSystemContainers({
        accountListingRetryMs: 30,
        allowLegacyPersonalContacts: true,
        awaitingUserEncryptionKeys: input.awaitingUserEncryptionKeys ?? false,
        currentOrganizationId: "org-1",
        currentRootContainerId: "root-1",
        enabled: true,
        isAuthenticated: true,
        logError: () => {},
        online,
        snapshotNodes: input.localNodes,
        snapshotReady: true,
        store,
        systemContainers: [input.spec],
      }),
    { initialProps: { online: input.online ?? true } },
  );
  return { ensureSystemContainer, refreshRootLane, rerender };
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

test("promotes offline local-only v1 Contacts when remote root refresh confirms no server Contacts exists", async () => {
  const localV1 = localNode("local-v1", V1_SLOT);
  await expectUploaded(
    renderPromotion({
      listedNodes: [localV1],
      localNodes: [localV1],
      spec: contactsSpec(),
    }),
    V1_SLOT,
  );
});

test("uploads a local-only v2 Contacts once the root listing confirms the account has none", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  await expectUploaded(
    renderPromotion({
      listedNodes: [localV2],
      localNodes: [localV2],
      spec: contactsSpec(),
    }),
    V2_SLOT,
  );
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

test("a paired install's copy is superseded by an account folder it knows only by name", () => {
  // The paired install derives v2 alone and finds the v1 folder by its name.
  const accountV1 = accountNode("account-v1", V1_SLOT);
  expect(
    findSupersededLocalContactsNodes({
      activeNode: accountV1,
      contactsContainer: contactsSpec("paired"),
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      nodes: [accountV1, localNode("local-v2", V2_SLOT)],
    }).map((node) => node.id),
  ).toEqual(["local-v2"]);
});

test("a local-only Contacts copy on another slot than the account's folder is superseded, in either direction", () => {
  const superseded = (activeNode: ContainerNode, copy: ContainerNode) =>
    findSupersededLocalContactsNodes({
      activeNode,
      contactsContainer: contactsSpec(),
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      nodes: [activeNode, copy],
    }).map((node) => node.id);
  const accountV1 = accountNode("account-v1", V1_SLOT);
  const accountV2 = accountNode("account-v2", V2_SLOT);

  // A first launch's earlier-slot copy beside the account's current folder.
  expect(superseded(accountV2, localNode("local-v1", V1_SLOT))).toEqual([
    "local-v1",
  ]);
  // A fresh sign-in's current-slot copy beside the account's earlier folder.
  expect(superseded(accountV1, localNode("local-v2", V2_SLOT))).toEqual([
    "local-v2",
  ]);
  // A copy on the folder's own slot is its twin, which the SDK folds.
  expect(superseded(accountV2, localNode("twin-v2", V2_SLOT))).toEqual([]);
});
