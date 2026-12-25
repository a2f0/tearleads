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
            createdAt: "2026-12-25T00:00:00.000Z",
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

test("useExplorerDocumentInfo refreshes only when this document's local metadata or avatar changes and preserves in-flight results across bursts", async () => {
  const summaryRef: { current: SummaryFixture } = {
    current: { avatar: null, updatedAt: "2026-12-25T00:00:00.000Z" },
  };
  const { client, emitSlices } = createPushClient(summaryRef);
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  restorers.push(() => clientSpy.mockRestore());

  const resolvers: Array<(info: DocumentInfo) => void> = [];
  let loadCalls = 0;
  const load = async (_localId: string): Promise<DocumentInfo> => {
    loadCalls += 1;
    if (loadCalls <= 2) {
      return new Promise<DocumentInfo>((resolve) => {
        resolvers.push(resolve);
      });
    }
    return makeDocumentInfo(summaryRef.current);
  };

  const view = renderHook(() =>
    useExplorerDocumentInfo({ load, localId: "loc-1" }),
  );
  await waitFor(() => expect(loadCalls).toBe(1));

  // Repeated invalidations arrive while the initial load is still in flight.
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
    emitSlices(["explorer", "contacts", "sync-queues"]);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });

  // The in-flight load still publishes its result instead of being discarded,
  // while one trailing load starts immediately behind it.
  await act(async () => {
    resolvers[0]?.(makeDocumentInfo(summaryRef.current));
    await Promise.resolve();
  });
  await waitFor(() => expect(loadCalls).toBe(2));
  expect(view.result.current.documentInfo?.local.title).toBe("Ada");
  expect(view.result.current.documentInfo?.local.avatar).toBeUndefined();

  await act(async () => {
    resolvers[1]?.(makeDocumentInfo(summaryRef.current));
    await Promise.resolve();
  });
  await waitFor(() =>
    expect(view.result.current.isLoadingDocumentInfo).toBe(false),
  );

  // Unrelated document writes (this document's summary unchanged) and
  // thumbnail-only / empty sync ticks do not reload Info.
  act(() => {
    emitSlices(["explorer", "document-session"]);
    emitSlices(["runtime", "sync-queues", "system-monitor"]);
    emitSlices(["explorer", "sync-queues"]);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  expect(loadCalls).toBe(2);

  // Hydrating this document's avatar triggers one live reload.
  summaryRef.current = {
    avatar: {
      blobId: "blob-1",
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-avatar-1",
    },
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
  act(() => {
    emitSlices([
      "explorer",
      "favorites",
      "document-session",
      "document-history",
      "calendar",
      "contacts",
      "sync-queues",
    ]);
  });
  await waitFor(() => {
    expect(view.result.current.documentInfo?.local.avatar).toEqual({
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-avatar-1",
    });
  });
  expect(loadCalls).toBe(3);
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
  act(() => {
    emitSlices(["explorer", "document-session"]);
    emitSlices(["runtime", "sync-queues", "system-monitor"]);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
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

test("useExplorerDocumentInfo does not retry a failed load on unrelated workspace writes until this document changes", async () => {
  const summaryRef: { current: SummaryFixture } = {
    current: { avatar: null, updatedAt: "2026-12-25T00:00:00.000Z" },
  };
  const { client, emitSlices } = createPushClient(summaryRef);
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  restorers.push(() => clientSpy.mockRestore());

  let loadCalls = 0;
  let shouldFail = true;
  const load = async (_localId: string): Promise<DocumentInfo> => {
    loadCalls += 1;
    if (shouldFail) {
      throw new Error("remote info unavailable");
    }
    return makeDocumentInfo(summaryRef.current);
  };

  const view = renderHook(() =>
    useExplorerDocumentInfo({ load, localId: "loc-1" }),
  );
  await waitFor(() => {
    expect(view.result.current.documentInfoError).toBe(
      "remote info unavailable",
    );
  });
  expect(loadCalls).toBe(1);

  // Unrelated writes while errored keep the error without spamming reloads.
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  expect(loadCalls).toBe(1);
  expect(view.result.current.documentInfoError).toBe("remote info unavailable");

  // Once this document's local summary actually changes, Info retries once.
  shouldFail = false;
  summaryRef.current = {
    avatar: {
      blobId: "blob-2",
      byteLength: 1024,
      mimeType: "image/png",
      storageKey: "key-recovered",
    },
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
  });
  await waitFor(() => {
    expect(view.result.current.documentInfo?.local.avatar?.storageKey).toBe(
      "key-recovered",
    );
  });
  expect(loadCalls).toBe(2);
});
