import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerNode,
  DocumentSearchResult,
  Tearleads,
} from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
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

const SAMPLE_SEARCH_ROW = {
  containerId: "ctr-1",
  documentKind: "contact",
  itemKind: "document",
  localId: "loc-1",
  snippetSegments: [],
  title: "Ada",
  updatedAt: "2026-12-25T00:00:00.000Z",
} as unknown as DocumentSearchResult["rows"][number];

function renderSearchQueryHarness(
  searchDocuments: () => Promise<DocumentSearchResult>,
) {
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(null);
  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    {
      containerContents: { searchDocuments },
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
  return renderHook(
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
}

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
  const resolvers: Array<(result: DocumentSearchResult) => void> = [];
  const view = renderSearchQueryHarness(
    () =>
      new Promise<DocumentSearchResult>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  await waitFor(() => expect(resolvers).toHaveLength(1));

  // Sustained refreshRevision advances while search #1 is slow do not cancel it.
  view.rerender({ refreshRevision: 2 });
  view.rerender({ refreshRevision: 3 });
  expect(resolvers).toHaveLength(1);

  await act(async () => {
    resolvers[0]?.({
      rows: [SAMPLE_SEARCH_ROW],
      totalCount: 1,
      unhydratedDocumentCount: 0,
    });
    await Promise.resolve();
  });

  // Search #1 published its rows and triggered one single trailing search.
  expect(readDisplayedSearchResults(view.result.current).rows).toEqual([
    SAMPLE_SEARCH_ROW,
  ]);
  await waitFor(() => expect(resolvers).toHaveLength(2));

  const hydratedMatch = {
    ...SAMPLE_SEARCH_ROW,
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

test("useDocumentSearchQuery recovers from a failed search when refreshRevision advances", async () => {
  let searchCalls = 0;
  let shouldFail = true;
  const view = renderSearchQueryHarness(async () => {
    searchCalls += 1;
    if (shouldFail) {
      throw new Error("database busy");
    }
    return {
      rows: [SAMPLE_SEARCH_ROW],
      totalCount: 1,
      unhydratedDocumentCount: 0,
    };
  });
  await waitFor(() => {
    expect(view.result.current.status).toBe("error");
  });
  expect(searchCalls).toBe(1);

  shouldFail = false;
  view.rerender({ refreshRevision: 2 });
  await waitFor(() => {
    expect(view.result.current.status).toBe("ready");
  });
  expect(readDisplayedSearchResults(view.result.current).rows).toEqual([
    SAMPLE_SEARCH_ROW,
  ]);
  expect(searchCalls).toBe(2);
});

const REAL_CONTACTS_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as ContainerSystemSlot;
const IMPOSTER_CONTACTS_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as ContainerSystemSlot;
const ITEM_WINDOW_SORT = { direction: "asc" as const, key: "name" as const };

type ItemWindowQuery = Parameters<
  ContainerDocumentQueries["listContainerItemWindow"]
>[0];

function makeWindowNode(
  overrides: Partial<ContainerNode> & Pick<ContainerNode, "id" | "name">,
): ContainerNode {
  return {
    effectiveAccessLevel: "admin",
    kind: "container",
    organizationId: "org-1",
    parentId: "root-1",
    syncState: syncedContainerDocumentObjectSyncState,
    systemSlot: null,
    ...overrides,
  };
}

async function queryVisibleSystemSlots(input: {
  readonly containerNodes: ReadonlyArray<ContainerNode>;
  readonly currentOrganizationId: string;
  readonly selectedNode: ContainerNode;
  readonly visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}): Promise<ReadonlyArray<string> | undefined> {
  const queries: ItemWindowQuery[] = [];
  const documentQueries = {
    listContainerItemWindow: async (query: ItemWindowQuery) => {
      queries.push(query);
      return { rows: [], totalCount: 0 };
    },
  } as unknown as ContainerDocumentQueries;

  renderHook(() =>
    useExplorerContainerItemWindow({
      ...input,
      documentListRevision: 0,
      documentQueries,
      enabled: true,
      limit: 50,
      offset: 0,
      sort: ITEM_WINDOW_SORT,
    }),
  );

  await waitFor(() => expect(queries).toHaveLength(1));
  return queries[0]?.visibleSystemSlots;
}

test("useExplorerContainerItemWindow aligns visible slots before resolution, filters imposters, and swaps foreign Trash", async () => {
  const root = makeWindowNode({ id: "root-1", name: "/", parentId: null });
  const contacts = makeWindowNode({
    id: "contacts-1",
    name: "Contacts",
    systemSlot: REAL_CONTACTS_SLOT,
  });
  const imposter = makeWindowNode({
    id: "contacts-imposter",
    name: "Contacts",
    systemSlot: IMPOSTER_CONTACTS_SLOT,
  });
  const ownTrash = deriveOrganizationTrashSystemSlot("org-1");

  expect(
    await queryVisibleSystemSlots({
      containerNodes: [
        root,
        contacts,
        makeWindowNode({ id: "trash-1", name: "Trash", systemSlot: ownTrash }),
      ],
      currentOrganizationId: "org-1",
      selectedNode: root,
      visibleSystemSlots: new Set(),
    }),
  ).toEqual([REAL_CONTACTS_SLOT, ownTrash].sort());

  const resolvedSlots = await queryVisibleSystemSlots({
    containerNodes: [root, contacts, imposter],
    currentOrganizationId: "org-1",
    selectedNode: root,
    visibleSystemSlots: new Set([REAL_CONTACTS_SLOT, ownTrash]),
  });
  expect(resolvedSlots).toEqual([REAL_CONTACTS_SLOT, ownTrash].sort());
  expect(resolvedSlots).not.toContain(IMPOSTER_CONTACTS_SLOT);

  const foreignRoot = makeWindowNode({
    id: "shared-root",
    name: "Shared Root",
    organizationId: "owner-org",
    parentId: null,
  });
  const viewerTrash = deriveOrganizationTrashSystemSlot("viewer-org");
  const ownerTrash = deriveOrganizationTrashSystemSlot("owner-org");
  const foreignSlots = await queryVisibleSystemSlots({
    containerNodes: [foreignRoot],
    currentOrganizationId: "viewer-org",
    selectedNode: foreignRoot,
    visibleSystemSlots: new Set([REAL_CONTACTS_SLOT, viewerTrash]),
  });
  expect(foreignSlots).toEqual([REAL_CONTACTS_SLOT, ownerTrash].sort());
  expect(foreignSlots).not.toContain(viewerTrash);
});
