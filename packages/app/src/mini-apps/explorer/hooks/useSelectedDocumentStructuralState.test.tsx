import { afterEach, expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createDestroyedWorkerLoader,
  createExplorerDocumentSummary,
  expectDestroyedWorkerTeardownStaysLocal,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import { useSelectDocumentProjection } from "./useSelectedDocumentStructuralState";

afterEach(() => {
  cleanup();
});

function sourceDocument(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return createExplorerDocumentSummary({
    containerId: "source-container",
    ...overrides,
  });
}

test("document projection selection updates immediately before async lookup", async () => {
  const selectedDocuments: Array<{ containerId: string; id: string }> = [];
  const selectedIds: Array<string | null> = [];
  const activationCalls: Array<{ containerId: string; documentId: string }> =
    [];
  let resolveDocument: ((value: DocumentSummary | null) => void) | undefined;
  const { result } = renderHook(() =>
    useSelectDocumentProjection({
      activateLinkedDocument: async (documentId, containerId) => {
        activationCalls.push({ containerId, documentId });
        return sourceDocument({ containerId });
      },
      loadDocumentSummary: async () =>
        new Promise<DocumentSummary | null>((resolve) => {
          resolveDocument = resolve;
        }),
      logError: () => undefined,
      selectDocument: (id, containerId) => {
        selectedDocuments.push({ containerId, id });
      },
      setSelectedId: (id) => {
        selectedIds.push(id);
      },
    }),
  );

  act(() => {
    result.current("document-1", "linked-container");
  });

  expect(selectedDocuments).toEqual([
    { containerId: "linked-container", id: "document-1" },
  ]);
  expect(selectedIds).toEqual([]);
  expect(activationCalls).toEqual([]);

  resolveDocument?.(sourceDocument());

  await waitFor(() => {
    expect(activationCalls).toEqual([
      { containerId: "linked-container", documentId: "document-1" },
    ]);
  });
});

test("document projection selection ignores superseded async lookups", async () => {
  const selectedDocuments: Array<{ containerId: string; id: string }> = [];
  const selectedIds: Array<string | null> = [];
  const pendingLoads = new Map<
    string,
    (value: DocumentSummary | null) => void
  >();
  const { result } = renderHook(() =>
    useSelectDocumentProjection({
      activateLinkedDocument: async () => null,
      loadDocumentSummary: async (localId) =>
        new Promise<DocumentSummary | null>((resolve) => {
          pendingLoads.set(localId, resolve);
        }),
      logError: () => undefined,
      selectDocument: (id, containerId) => {
        selectedDocuments.push({ containerId, id });
      },
      setSelectedId: (id) => {
        selectedIds.push(id);
      },
    }),
  );

  act(() => {
    result.current("document-1", "first-container");
    result.current("document-2", "second-container");
  });

  await act(async () => {
    pendingLoads.get("document-2")?.(
      sourceDocument({ containerId: "second-container", id: "document-2" }),
    );
    await Promise.resolve();
  });
  await act(async () => {
    pendingLoads.get("document-1")?.(null);
    await Promise.resolve();
  });

  expect(selectedDocuments).toEqual([
    { containerId: "first-container", id: "document-1" },
    { containerId: "second-container", id: "document-2" },
  ]);
  expect(selectedIds).toEqual([]);
});

test("a failed linked-document activation reports the original error", async () => {
  const failure = new Error("activation failed");
  const logged: Array<[string | Error, unknown]> = [];
  const { result } = renderHook(() =>
    useSelectDocumentProjection({
      activateLinkedDocument: async () => {
        throw failure;
      },
      loadDocumentSummary: async () =>
        sourceDocument({ containerId: "other-container" }),
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
      selectDocument: () => undefined,
      setSelectedId: () => undefined,
    }),
  );

  act(() => {
    result.current("document-1", "linked-container");
  });

  await waitFor(() => {
    expect(logged).toEqual([
      ["Failed to select the linked explorer document", failure],
    ]);
  });
});

test("a linked-document selection lost to database teardown stays local", async () => {
  const worker = createDestroyedWorkerLoader();
  const { result } = renderHook(() =>
    useSelectDocumentProjection({
      activateLinkedDocument: async () => null,
      loadDocumentSummary: worker.load,
      logError: worker.logError,
      selectDocument: () => undefined,
      setSelectedId: () => undefined,
    }),
  );

  await expectDestroyedWorkerTeardownStaysLocal({
    getLoadCount: worker.getLoadCount,
    logged: worker.logged,
    trigger: () => result.current("document-1", "linked-container"),
  });
});
