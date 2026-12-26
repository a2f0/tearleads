import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  accountNode,
  contactsSpec,
  localNode,
  unnamedAccountNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

const flush = () => advance(0);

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
  /** Held open by a test: the first upload is queued once this resolves. */
  readonly uploadGate?: Promise<void>;
  readonly spec: UserSystemContainer;
}) {
  let nodes = input.localNodes;
  const ensureSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>
    ) => {
      await input.uploadGate;
      return input.localNodes[0] ?? null;
    },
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
  };
}

/** The install listed the account and uploaded nothing. */
async function expectListedWithoutUpload(
  promotion: ReturnType<typeof renderPromotion>,
) {
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(promotion.refreshRootLane.mock.calls[0]).toEqual([
    { confirmRootChildListing: true, includeActiveRootChildLane: true },
  ]);
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
}

/** The install listed the account, which had none, and uploaded its copy. */
async function expectUploaded(
  promotion: ReturnType<typeof renderPromotion>,
  copyId: string,
) {
  await flush();
  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(promotion.ensureSystemContainer.mock.calls[0]).toEqual([
    V2_SLOT,
    "Contacts",
    { icon: "theme:address-book", localCopyId: copyId },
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

test("a first launch's earlier-slot Contacts is uploaded on the current slot", async () => {
  // Uploaded where it was made, it would sit beside the folder another
  // install uploads on the current slot: the API keeps one folder per slot.
  const localV1 = localNode("local-v1", V1_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV1],
    localNodes: [localV1],
    spec: contactsSpec(),
  });

  await expectUploaded(promotion, "local-v1");
  // Only after the listing that showed that the account has none.
  expect(promotion.refreshRootLane.mock.invocationCallOrder[0]).toBeLessThan(
    promotion.ensureSystemContainer.mock.invocationCallOrder[0] ?? 0,
  );
});

test("asks again when the session's root changed while the upload was being queued", async () => {
  // The run for the new scope found this folder in flight and skipped it.
  const localV1 = localNode("local-v1", V1_SLOT);
  const uploadGate = Promise.withResolvers<void>();
  const promotion = renderPromotion({
    listedNodes: [localV1],
    localNodes: [localV1],
    spec: contactsSpec(),
    uploadGate: uploadGate.promise,
  });
  await flush();
  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1);

  promotion.rerender({ online: true, rootId: "adopted-root" });
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  uploadGate.resolve();
  await flush();
  await advance(30);

  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(2);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});

test("uploads a local-only v2 Contacts once the root listing confirms the account has none", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  const promotion = renderPromotion({
    listedNodes: [localV2],
    localNodes: [localV2],
    spec: contactsSpec(),
  });
  await expectUploaded(promotion, "local-v2");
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
    await flush();
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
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
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();

  // Nothing in the tree changed; only the pause brings the next attempt.
  promotion.refreshRootLane.mockImplementation(async () => true);
  await advance(29);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1);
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

  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(promotion.ensureSystemContainer).not.toHaveBeenCalled();
  await advance(30);
  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});

test("each unanswered listing doubles the pause before the next", async () => {
  const promotion = renderPromotion({
    listedNodes: "unavailable",
    localNodes: [localNode("local-v2", V2_SLOT)],
    spec: contactsSpec(),
  });
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);

  // From the hook's shortened 30 ms: 30, 60, 120.
  for (const [index, pauseMs] of [30, 60, 120].entries()) {
    const callsBefore = index + 1;
    await advance(pauseMs - 1);
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(callsBefore);
    await advance(1);
    expect(promotion.refreshRootLane).toHaveBeenCalledTimes(callsBefore + 1);
  }
});

test("an ask that goes unanswered after the device went offline starts no pause", async () => {
  const localV2 = localNode("local-v2", V2_SLOT);
  const listing = Promise.withResolvers<boolean>();
  const promotion = renderPromotion({
    firstListing: listing.promise,
    listedNodes: "unavailable",
    localNodes: [localV2],
    spec: contactsSpec(),
  });
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);

  promotion.rerender({ online: false });
  listing.resolve(false);
  await flush();
  // Several pauses pass: nothing asks while asking cannot succeed.
  await advance(200);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);

  // Back online, the check runs at once, not after a pause left over.
  promotion.rerender({ online: true });
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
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
  await flush();
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(1);

  promotion.rerender({ online: true, rootId: "adopted-root" });
  listing.resolve(true);
  await flush();
  await advance(30);

  expect(promotion.ensureSystemContainer).toHaveBeenCalledTimes(1);
  expect(promotion.refreshRootLane).toHaveBeenCalledTimes(2);
});
