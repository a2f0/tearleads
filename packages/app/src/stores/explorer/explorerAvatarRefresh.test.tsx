import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  createEngineClient,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useExplorerDocumentInfoLoader } from "./documentInfo";
import * as DocumentRuntime from "./documentRuntime";
import { useExplorerDocumentSummaryState } from "./useExplorerDocumentSummaryState";

const restorers: Array<() => void> = [];
afterEach(async () => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    await restore();
  }
});

function createPushClient() {
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const transport: EngineTransport = {
    async execute() {
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };
  const client = createEngineClient(transport);
  restorers.push(() => client.close().then(() => undefined));
  return {
    client,
    emitSlices: (slices: ReadonlyArray<string>) => {
      pushHandlers?.onInvalidateSlices?.(slices);
    },
  };
}

test("useExplorerDocumentInfoLoader refreshes on hydrated attachment invalidations and ignores thumbnail or empty sync ticks", () => {
  const { client, emitSlices } = createPushClient();
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    {
      containerContents: { loadDocumentInfo: async () => ({}) },
    } as unknown as Tearleads,
  );
  const linksSpy = spyOn(
    DocumentRuntime,
    "useExplorerDocumentLinks",
  ).mockReturnValue({
    openDocument: () => ({
      getSnapshot: () => ({ syncing: false }),
      subscribe: () => () => undefined,
    }),
  } as unknown as ReturnType<typeof DocumentRuntime.useExplorerDocumentLinks>);
  restorers.push(
    () => clientSpy.mockRestore(),
    () => tearleadsSpy.mockRestore(),
    () => linksSpy.mockRestore(),
  );

  const appData: Pick<TearleadsProvider.RuntimeSnapshot, "auth" | "state"> = {
    auth: {
      authToken: null,
      defaultOrganizationId: null,
      isAuthenticated: true,
      organizationId: null,
      userId: "user-1",
    },
    state: {
      containerId: "ctr-1",
      domainScope: createDomainScope(),
      events: [],
      online: true,
      peerScope: null,
      serverEventsConnected: true,
      serverEventsConnectionGeneration: 1,
      serverEventsPendingConnectAttempt: 0,
    },
  };

  const view = renderHook(() =>
    useExplorerDocumentInfoLoader({
      appData,
      documentContainerId: "ctr-1",
      documentId: null,
      documentKind: "contact",
      documentLocalId: "loc-1",
      documentUpdatedAt: "2026-12-25T00:00:00.000Z",
    }),
  );
  const initialLoader = view.result.current;

  act(() => {
    emitSlices(["explorer", "document-session"]);
    emitSlices(["runtime", "sync-queues", "system-monitor"]);
  });
  expect(view.result.current).toBe(initialLoader);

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
  expect(view.result.current).not.toBe(initialLoader);
});

test("useExplorerDocumentSummaryState bumps documentListRevision on document/attachment invalidations and ignores thumbnail-only writes", async () => {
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
  const view = renderHook(() =>
    useExplorerDocumentSummaryState(
      "ready",
      domainScope,
      "ctr-1",
      "org-1",
      documentQueries,
    ),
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

  // Rapid document/attachment hydrations coalesce into one revision bump.
  act(() => {
    emitSlices(["explorer", "sync-queues"]);
    emitSlices(["explorer", "contacts", "sync-queues"]);
  });
  await waitFor(() => {
    expect(view.result.current.documentListRevision).toBe(initialRevision + 1);
  });
});
