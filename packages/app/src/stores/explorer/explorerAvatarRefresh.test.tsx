import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  createEngineClient,
  type DocumentInfo,
  type EngineClientCommandResult,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useExplorerDocumentInfo } from "../../mini-apps/explorer/detail/document/useExplorerDocumentInfo";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useExplorerDocumentSummaryState } from "./useExplorerDocumentSummaryState";

const restorers: Array<() => void> = [];
afterEach(async () => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    await restore();
  }
});

interface SummaryFixture {
  avatar: {
    blobId: string | null;
    byteLength: number;
    mimeType: string | null;
    storageKey: string;
  } | null;
  updatedAt: string;
}

const DEFAULT_UPDATED_AT = "2026-12-25T00:00:00.000Z";

function createPushClient(summaryRef?: { current: SummaryFixture }) {
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  const transport: EngineTransport = {
    async execute(command): Promise<EngineClientCommandResult> {
      if (command.method === "loadDocumentSummary" && summaryRef) {
        return {
          document: {
            accessStateHash: null,
            avatar: summaryRef.current.avatar,
            containerId: "ctr-1",
            createdAt: DEFAULT_UPDATED_AT,
            documentId: "srv-1",
            documentKind: "contact",
            effectiveAccessLevel: "admin",
            icon: null,
            localId: command.localId,
            organizationId: "org-1",
            title: "Ada",
            updatedAt: summaryRef.current.updatedAt,
          },
          kind: "documentSummary",
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  };
  const client = createEngineClient(transport);
  restorers.push(() => client.close().then(() => undefined));
  return {
    client,
    emitSlices: (slices: ReadonlyArray<string>) => {
      pushRef.current?.onInvalidateSlices?.(slices);
    },
  };
}

function makeDocumentInfo(summary: SummaryFixture): DocumentInfo {
  return {
    attachments: [],
    attribution: null,
    local: {
      accessEpoch: null,
      accessStateHash: null,
      ...(summary.avatar
        ? {
            avatar: {
              byteLength: summary.avatar.byteLength,
              mimeType: summary.avatar.mimeType,
              storageKey: summary.avatar.storageKey,
            },
          }
        : {}),
      containerId: "ctr-1",
      documentId: "srv-1",
      documentKind: "contact",
      icon: null,
      lastCommitLsn: null,
      localId: "loc-1",
      peerPreemptionCount: 0,
      pendingAttachmentByteLength: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      syncFailureAttemptedAt: null,
      syncFailureCode: null,
      syncFailureMessage: null,
      syncStatus: "synced",
      title: "Ada",
      updatedAt: summary.updatedAt,
      voidUpdateCount: 0,
    },
    remoteInfo: null,
  };
}

function setupDocumentInfoHarness(
  load: (localId: string) => Promise<DocumentInfo>,
) {
  const summaryRef: { current: SummaryFixture } = {
    current: { avatar: null, updatedAt: DEFAULT_UPDATED_AT },
  };
  const { client, emitSlices } = createPushClient(summaryRef);
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  restorers.push(() => clientSpy.mockRestore());
  const view = renderHook(() =>
    useExplorerDocumentInfo({ load, localId: "loc-1" }),
  );
  return { emitSlices, summaryRef, view };
}

function setupFailingDocumentInfoHarness(errorMessage: string) {
  let loadCalls = 0;
  let shouldFail = true;
  const harness = setupDocumentInfoHarness(async () => {
    loadCalls += 1;
    if (shouldFail) {
      throw new Error(errorMessage);
    }
    return makeDocumentInfo(harness.summaryRef.current);
  });
  return {
    ...harness,
    getLoadCalls: () => loadCalls,
    setShouldFail: (next: boolean) => {
      shouldFail = next;
    },
  };
}

function emitAvatarUpdate(
  harness: ReturnType<typeof setupDocumentInfoHarness>,
  avatar: NonNullable<SummaryFixture["avatar"]>,
  slices: ReadonlyArray<string> = ["explorer", "sync-queues"],
) {
  harness.summaryRef.current = { avatar, updatedAt: DEFAULT_UPDATED_AT };
  act(() => {
    harness.emitSlices(slices);
  });
}

async function recoverWithAvatarUpdate(
  harness: ReturnType<typeof setupFailingDocumentInfoHarness>,
  avatar: NonNullable<SummaryFixture["avatar"]>,
) {
  harness.setShouldFail(false);
  emitAvatarUpdate(harness, avatar);
  await waitFor(() => {
    expect(
      harness.view.result.current.documentInfo?.local.avatar?.storageKey,
    ).toBe(avatar.storageKey);
  });
}

async function emitAndWaitCoalesce(
  emitSlices: (slices: ReadonlyArray<string>) => void,
  batches: ReadonlyArray<ReadonlyArray<string>>,
) {
  act(() => {
    for (const slices of batches) {
      emitSlices(slices);
    }
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
}

test("useExplorerDocumentInfo refreshes only when this document's local metadata or avatar changes and preserves in-flight results across bursts", async () => {
  const resolvers: Array<(info: DocumentInfo) => void> = [];
  let loadCalls = 0;
  const harness = setupDocumentInfoHarness(async () => {
    loadCalls += 1;
    if (loadCalls <= 2) {
      return new Promise<DocumentInfo>((resolve) => {
        resolvers.push(resolve);
      });
    }
    return makeDocumentInfo(harness.summaryRef.current);
  });
  await waitFor(() => expect(loadCalls).toBe(1));

  // Repeated invalidations arrive while the initial load is still in flight.
  await emitAndWaitCoalesce(harness.emitSlices, [
    ["explorer", "sync-queues"],
    ["explorer", "contacts", "sync-queues"],
  ]);

  // The in-flight load still publishes its result instead of being discarded,
  // while one trailing load starts immediately behind it.
  await act(async () => {
    resolvers[0]?.(makeDocumentInfo(harness.summaryRef.current));
    await Promise.resolve();
  });
  await waitFor(() => expect(loadCalls).toBe(2));
  expect(harness.view.result.current.documentInfo?.local.title).toBe("Ada");
  expect(
    harness.view.result.current.documentInfo?.local.avatar,
  ).toBeUndefined();

  await act(async () => {
    resolvers[1]?.(makeDocumentInfo(harness.summaryRef.current));
    await Promise.resolve();
  });
  await waitFor(() =>
    expect(harness.view.result.current.isLoadingDocumentInfo).toBe(false),
  );

  // Unrelated document writes and thumbnail-only / empty sync ticks do not reload Info.
  await emitAndWaitCoalesce(harness.emitSlices, [
    ["explorer", "document-session"],
    ["runtime", "sync-queues", "system-monitor"],
    ["explorer", "sync-queues"],
  ]);
  expect(loadCalls).toBe(2);

  // Hydrating this document's avatar triggers one live reload.
  emitAvatarUpdate(
    harness,
    {
      blobId: "blob-1",
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-avatar-1",
    },
    [
      "explorer",
      "favorites",
      "document-session",
      "document-history",
      "calendar",
      "contacts",
      "sync-queues",
    ],
  );
  await waitFor(() => {
    expect(harness.view.result.current.documentInfo?.local.avatar).toEqual({
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-avatar-1",
    });
  });
  expect(loadCalls).toBe(3);
});

test("useExplorerDocumentInfo ignores unrelated writes while errored and recovers on the first real change to this document", async () => {
  const harness = setupFailingDocumentInfoHarness("remote info unavailable");
  await waitFor(() => {
    expect(harness.view.result.current.documentInfoError).toBe(
      "remote info unavailable",
    );
  });
  expect(harness.getLoadCalls()).toBe(1);

  // Unrelated writes while errored keep the error without spamming reloads.
  await emitAndWaitCoalesce(harness.emitSlices, [["explorer", "sync-queues"]]);
  await emitAndWaitCoalesce(harness.emitSlices, [["explorer", "sync-queues"]]);
  expect(harness.getLoadCalls()).toBe(1);

  // Once this document's local summary changes, Info retries once and recovers.
  await recoverWithAvatarUpdate(harness, {
    blobId: "blob-2",
    byteLength: 1024,
    mimeType: "image/png",
    storageKey: "key-recovered",
  });
  expect(harness.getLoadCalls()).toBe(2);

  // A subsequent failed reload after another change also ignores unrelated writes
  // even while the prior loaded local snapshot remains on screen.
  harness.setShouldFail(true);
  emitAvatarUpdate(harness, {
    blobId: "blob-3",
    byteLength: 2048,
    mimeType: "image/webp",
    storageKey: "key-after-failed-reload",
  });
  await waitFor(() => {
    expect(harness.view.result.current.documentInfoError).toBe(
      "remote info unavailable",
    );
  });
  expect(harness.getLoadCalls()).toBe(3);

  await emitAndWaitCoalesce(harness.emitSlices, [["explorer", "sync-queues"]]);
  await emitAndWaitCoalesce(harness.emitSlices, [["explorer", "sync-queues"]]);
  expect(harness.getLoadCalls()).toBe(3);
  expect(harness.view.result.current.documentInfoError).toBe(
    "remote info unavailable",
  );
});

test("useExplorerDocumentInfo recovers on the very first invalidation after a failed initial load when this document changes", async () => {
  const harness = setupFailingDocumentInfoHarness("initial load failed");
  await waitFor(() => {
    expect(harness.view.result.current.documentInfoError).toBe(
      "initial load failed",
    );
  });

  // Very first invalidation after mount baseline is this document's avatar hydration.
  await recoverWithAvatarUpdate(harness, {
    blobId: "blob-first",
    byteLength: 2048,
    mimeType: "image/webp",
    storageKey: "key-first-invalidation",
  });
  expect(harness.getLoadCalls()).toBe(2);
});

test("useExplorerDocumentSummaryState coalesces workspace-wide refreshes across container switches and ignores thumbnail-only writes", async () => {
  const { client, emitSlices } = createPushClient();
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    {
      documents: { subscribe: () => () => undefined },
    } as unknown as Tearleads,
  );
  restorers.push(
    () => clientSpy.mockRestore(),
    () => tearleadsSpy.mockRestore(),
  );

  const domainScope = createDomainScope();
  const documentQueries = {} as ContainerDocumentQueries;
  const view = renderHook(
    ({ containerId }: { containerId: string }) =>
      useExplorerDocumentSummaryState(
        "ready",
        domainScope,
        containerId,
        "org-1",
        documentQueries,
      ),
    { initialProps: { containerId: "ctr-1" } },
  );
  const initialRevision = view.result.current.documentListRevision;

  // Thumbnail-only and empty sync invalidations do not bump the list revision.
  await emitAndWaitCoalesce(emitSlices, [
    ["explorer", "document-session"],
    ["runtime", "sync-queues", "system-monitor"],
  ]);
  expect(view.result.current.documentListRevision).toBe(initialRevision);

  // Switching containers while a workspace-wide engine refresh is pending must
  // not cancel the pending documentListRevision bump.
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
    emitSlices(["explorer", "contacts", "sync-queues"]);
  });
  view.rerender({ containerId: "ctr-2" });

  await waitFor(() => {
    expect(view.result.current.documentListRevision).toBe(initialRevision + 1);
  });
});
