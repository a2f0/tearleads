import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerNode,
  DocumentSearchResult,
  Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useExplorerContainerItemWindow } from "../../mini-apps/explorer/detail/container/explorerContainerItemWindow";
import { readDisplayedSearchResults } from "../../mini-apps/shared/search/searchQueryMachine";
import { useDocumentSearchQuery } from "../../mini-apps/shared/search/useDocumentSearchQuery";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useExplorerContainerItemWindow publishes a slow listing across revision bumps then runs one trailing reload", async () => {
  const resolvers: Array<
    (window: {
      rows: ReadonlyArray<ContainerItemRow>;
      totalCount: number;
    }) => void
  > = [];
  const documentQueries = {
    listContainerItemWindow: () =>
      new Promise<{
        rows: ReadonlyArray<ContainerItemRow>;
        totalCount: number;
      }>((resolve) => {
        resolvers.push(resolve);
      }),
  } as unknown as ContainerDocumentQueries;
  const folder = {
    id: "ctr-1",
    name: "Folder",
    organizationId: "org-1",
    parentId: null,
    syncState: { status: "synced" },
    systemSlot: null,
  } as unknown as ContainerNode;
  const containerNodes = [folder];
  const sort = { direction: "asc" as const, key: "name" as const };
  const emptySlots = new Set<NonNullable<ContainerNode["systemSlot"]>>();

  const view = renderHook(
    ({ revision }: { revision: number }) =>
      useExplorerContainerItemWindow({
        containerNodes,
        currentOrganizationId: "org-1",
        documentListRevision: revision,
        documentQueries,
        enabled: true,
        limit: 50,
        offset: 0,
        selectedNode: folder,
        sort,
        visibleSystemSlots: emptySlots,
      }),
    { initialProps: { revision: 0 } },
  );
  expect(resolvers).toHaveLength(1);

  // Repeated list-revision bumps while load #1 is slow must not cancel load #1.
  view.rerender({ revision: 1 });
  view.rerender({ revision: 2 });
  expect(resolvers).toHaveLength(1);

  const firstRow = {
    containerId: "ctr-1",
    documentId: "srv-1",
    documentKind: "contact",
    icon: null,
    id: "loc-1",
    itemKind: "document",
    title: "Ada",
    updatedAt: "2026-12-25T00:00:00.000Z",
  } as unknown as ContainerItemRow;
  await act(async () => {
    resolvers[0]?.({ rows: [firstRow], totalCount: 1 });
    await Promise.resolve();
  });

  // Load #1 published its rows and exactly one trailing reload started.
  expect(view.result.current.rows).toEqual([firstRow]);
  await waitFor(() => expect(resolvers).toHaveLength(2));

  const hydratedRow = {
    ...firstRow,
    avatar: {
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-1",
    },
  } as unknown as ContainerItemRow;
  await act(async () => {
    resolvers[1]?.({ rows: [hydratedRow], totalCount: 1 });
    await Promise.resolve();
  });
  expect(view.result.current.rows).toEqual([hydratedRow]);
  expect(resolvers).toHaveLength(2);
});

test("useDocumentSearchQuery publishes a slow search across refreshRevision bumps then runs one trailing search", async () => {
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(null);
  const resolvers: Array<(result: DocumentSearchResult) => void> = [];
  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    {
      containerContents: {
        searchDocuments: () =>
          new Promise<DocumentSearchResult>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    } as unknown as Tearleads,
  );
  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockReturnValue({
    infra: { dbStatus: "ready" },
    util: { logError: () => undefined },
  } as unknown as TearleadsProvider.RuntimeSnapshot);
  restorers.push(
    () => clientSpy.mockRestore(),
    () => tearleadsSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );

  const searchScope = { kind: "global" as const };
  const sort = { direction: "desc" as const, key: "relevance" as const };
  const emptyStrings: ReadonlyArray<string> = [];
  const view = renderHook(
    ({ refreshRevision }: { refreshRevision: number }) =>
      useDocumentSearchQuery({
        containersReady: true,
        currentOrganizationId: "org-1",
        documentKindsFilterList: undefined,
        effectiveQuery: "ada",
        limit: 50,
        offset: 0,
        progressRefreshRevision: 0,
        refreshRevision,
        searchScope,
        sort,
        visibleForeignSystemContainerNames: emptyStrings,
        visibleSystemSlots: emptyStrings,
      }),
    { initialProps: { refreshRevision: 1 } },
  );
  await waitFor(() => expect(resolvers).toHaveLength(1));

  // Sustained refreshRevision advances while search #1 is slow do not cancel it.
  view.rerender({ refreshRevision: 2 });
  view.rerender({ refreshRevision: 3 });
  expect(resolvers).toHaveLength(1);

  const initialMatch = {
    containerId: "ctr-1",
    documentKind: "contact",
    itemKind: "document",
    localId: "loc-1",
    snippetSegments: [],
    title: "Ada",
    updatedAt: "2026-12-25T00:00:00.000Z",
  } as unknown as DocumentSearchResult["rows"][number];
  await act(async () => {
    resolvers[0]?.({
      rows: [initialMatch],
      totalCount: 1,
      unhydratedDocumentCount: 0,
    });
    await Promise.resolve();
  });

  // Search #1 published its rows and triggered one single trailing search.
  expect(readDisplayedSearchResults(view.result.current).rows).toEqual([
    initialMatch,
  ]);
  await waitFor(() => expect(resolvers).toHaveLength(2));

  const hydratedMatch = {
    ...initialMatch,
    avatar: {
      byteLength: 4096,
      mimeType: "image/webp",
      storageKey: "key-1",
    },
  } as unknown as DocumentSearchResult["rows"][number];
  await act(async () => {
    resolvers[1]?.({
      rows: [hydratedMatch],
      totalCount: 1,
      unhydratedDocumentCount: 0,
    });
    await Promise.resolve();
  });
  expect(readDisplayedSearchResults(view.result.current).rows).toEqual([
    hydratedMatch,
  ]);
  expect(resolvers).toHaveLength(2);
});
