import { afterEach, expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { getLinkedContainerDetails } from "./ExplorerDocumentDetail";
import { useExplorerDocumentSummary } from "./useExplorerDocumentSummary";

afterEach(cleanup);

const nodes = [
  {
    id: "root-container",
    kind: "container",
    name: "Root",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
  {
    icon: "playlist",
    id: "archive-container",
    kind: "container",
    name: "Archive",
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
  },
] satisfies ReadonlyArray<ContainerNode>;

test("linked container details preserve order, names, and fallback labels", () => {
  expect(
    getLinkedContainerDetails(
      nodes,
      ["archive-container", "missing-container", "root-container"],
      "root-container",
    ),
  ).toEqual([
    {
      available: true,
      canWrite: true,
      icon: "playlist",
      id: "archive-container",
      isActive: false,
      label: "Archive",
    },
    {
      available: false,
      canWrite: false,
      icon: null,
      id: "missing-container",
      isActive: false,
      label: "missing-container",
    },
    {
      available: true,
      canWrite: true,
      icon: null,
      id: "root-container",
      isActive: true,
      label: "Root",
    },
  ]);
});

test("linked container details preserve first matching node names", () => {
  expect(
    getLinkedContainerDetails(
      [
        ...nodes,
        {
          id: "root-container",
          kind: "container",
          name: "Duplicate Root",
          organizationId: "org-1",
          parentId: null,
          syncState: syncedContainerDocumentObjectSyncState,
        },
      ],
      ["root-container"],
      "root-container",
    ),
  ).toEqual([
    {
      available: true,
      canWrite: true,
      icon: null,
      id: "root-container",
      isActive: true,
      label: "Root",
    },
  ]);
});

function makeSummary(
  id: string,
  title: string,
  containerId: string | null = null,
): DocumentSummary {
  return {
    containerId,
    documentId: `remote-${id}`,
    documentKind: "note",
    id,
    title,
    updatedAt: "2026-05-17T00:00:00.000Z",
  };
}

test("useExplorerDocumentSummary retains summary while reloading the same document and fails closed", async () => {
  const orphan = makeSummary("orphan-1", "Recovered Note", null);
  const firstLoad: (id: string) => Promise<DocumentSummary | null> = async () =>
    orphan;
  const view = renderHook(
    ({
      loadDocumentSummary,
      localId,
    }: {
      loadDocumentSummary: (id: string) => Promise<DocumentSummary | null>;
      localId: string;
    }) =>
      useExplorerDocumentSummary({
        fallbackDocumentSummary: null,
        loadDocumentSummary,
        localId,
      }),
    { initialProps: { loadDocumentSummary: firstLoad, localId: "orphan-1" } },
  );

  await waitFor(() => expect(view.result.current.documentSummary).toBe(orphan));
  expect(view.result.current.isLoadingDocumentSummary).toBe(false);

  const pendingRefresh = Promise.withResolvers<DocumentSummary | null>();
  view.rerender({
    loadDocumentSummary: () => pendingRefresh.promise,
    localId: "orphan-1",
  });
  expect(view.result.current.documentSummary).toBe(orphan);
  expect(view.result.current.isLoadingDocumentSummary).toBe(false);

  const updated = makeSummary("orphan-1", "Recovered Note (Updated)", null);
  await act(async () => pendingRefresh.resolve(updated));
  expect(view.result.current.documentSummary).toBe(updated);

  const pendingRevoke = Promise.withResolvers<DocumentSummary | null>();
  view.rerender({
    loadDocumentSummary: () => pendingRevoke.promise,
    localId: "orphan-1",
  });
  expect(view.result.current.documentSummary).toBe(updated);
  await act(async () => pendingRevoke.resolve(null));
  expect(view.result.current.documentSummary).toBeNull();
});

test("useExplorerDocumentSummary clears retained summary when navigating to a different localId", async () => {
  const first = makeSummary("doc-1", "First");
  const firstLoad: (id: string) => Promise<DocumentSummary | null> = async () =>
    first;
  const pendingSecond = Promise.withResolvers<DocumentSummary | null>();
  const view = renderHook(
    ({
      loadDocumentSummary,
      localId,
    }: {
      loadDocumentSummary: (id: string) => Promise<DocumentSummary | null>;
      localId: string;
    }) =>
      useExplorerDocumentSummary({
        fallbackDocumentSummary: null,
        loadDocumentSummary,
        localId,
      }),
    {
      initialProps: {
        loadDocumentSummary: firstLoad,
        localId: "doc-1",
      },
    },
  );

  await waitFor(() => expect(view.result.current.documentSummary).toBe(first));

  view.rerender({
    loadDocumentSummary: () => pendingSecond.promise,
    localId: "doc-2",
  });
  expect(view.result.current.documentSummary).toBeNull();
  expect(view.result.current.isLoadingDocumentSummary).toBe(true);

  // Returning to doc-1 after navigating away must not resurrect stale retained state.
  const pendingBack = Promise.withResolvers<DocumentSummary | null>();
  view.rerender({
    loadDocumentSummary: () => pendingBack.promise,
    localId: "doc-1",
  });
  expect(view.result.current.documentSummary).toBeNull();
  expect(view.result.current.isLoadingDocumentSummary).toBe(true);

  const freshFirst = makeSummary("doc-1", "First (Fresh)");
  await act(async () => pendingBack.resolve(freshFirst));
  expect(view.result.current.documentSummary).toBe(freshFirst);
});
