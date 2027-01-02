import { expect } from "bun:test";
import type {
  ContainerDocumentLinks,
  ContainerNode,
  DocumentSummary,
  MoveDocumentToContainerInput,
} from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useSelectedDocumentActions } from "../../../src/mini-apps/explorer/hooks/useSelectedDocumentActions";
import { createCanonicalSelfContactIdentity } from "../../../src/mini-apps/explorer/model/canonicalSelfContact.testUtils";
import {
  createExplorerContainerRulesContext,
  type ExplorerContainerRulesContext,
} from "../../../src/mini-apps/explorer/model/containerRules";

export const DESTROYED_WORKER_ERROR_MESSAGE =
  "Database worker client has been destroyed.";

export function createExplorerContainerNode(
  id: string,
  overrides: Partial<Omit<ContainerNode, "id">> = {},
): ContainerNode {
  return {
    id,
    kind: "container",
    name: overrides.name ?? id,
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

export function createExplorerDocumentSummary(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    containerId: "root-container",
    documentId: "remote-document-1",
    id: "document-1",
    title: "Document 1",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  };
}

export async function createExplorerRulesContextFixture(
  overrides: Partial<
    Omit<
      Parameters<typeof createExplorerContainerRulesContext>[0],
      "selfContactIdentity"
    >
  > = {},
) {
  const selfContactIdentity =
    await createCanonicalSelfContactIdentity("fingerprint");
  const rulesContext = createExplorerContainerRulesContext({
    contactsContainerId: "contacts-container",
    contactsSystemSlot: "contacts-slot",
    currentOrganizationId: "org-1",
    selfContactIdentity,
    trashSystemSlot: "trash-slot",
    ...overrides,
  });
  return { rulesContext, selfContactIdentity };
}

export function renderSelectedDocumentActionsHarness(params: {
  /** What the data layer allows or answers, where a test needs its own. */
  appData?: Partial<ContainerDocumentLinks> | undefined;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId?:
    | ReadonlyMap<string, ReadonlyArray<string>>
    | undefined;
  loadDocumentSummary?:
    | ((id: string, containerId?: string) => Promise<DocumentSummary | null>)
    | undefined;
  loadOrphanedDocumentSummary?:
    | ((localId: string) => Promise<DocumentSummary | null>)
    | undefined;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged?: ((ids: Iterable<string>) => void) | undefined;
  rulesContext: ExplorerContainerRulesContext;
}) {
  const { documentSummaries, nodes, rulesContext } = params;
  const moves: Array<MoveDocumentToContainerInput> = [];
  const purges: Array<{
    readonly expectedContainerId?: string | null | undefined;
    readonly expectedTrashId?: string | null | undefined;
    readonly note: DocumentSummary;
  }> = [];
  const linkedContainerIdsByDocumentId =
    params.linkedContainerIdsByDocumentId ??
    new Map(
      documentSummaries.flatMap((document) =>
        document.documentId === null ? [] : [[document.documentId, []]],
      ),
    );
  const appData = {
    canMutateDocumentLinks: true,
    canMutateUnsyncedDocumentLinks: true,
    infra: { dbStatus: "ready" },
    moveDocumentToContainer: async (input: MoveDocumentToContainerInput) => {
      moves.push(input);
      return {
        linksChanged: false,
        note: { ...input.note, containerId: input.targetContainerId },
      };
    },
    purgeDocument: async (
      input: Parameters<ContainerDocumentLinks["purgeDocument"]>[0],
    ) => {
      purges.push(input);
      return {
        documentId: input.note.documentId ?? input.note.id,
        purgedAt: "2026-12-28T00:00:00.000Z",
        reclaimedBlobStorageKeys: [],
      };
    },
    ...params.appData,
  } as unknown as ContainerDocumentLinks;

  const view = renderHook(() =>
    useSelectedDocumentActions({
      appData,
      documentSummaries,
      expandNode: () => undefined,
      linkedContainerIdsByDocumentId,
      loadDocumentSummary:
        params.loadDocumentSummary ??
        (async (localId) =>
          documentSummaries.find((document) => document.id === localId) ??
          null),
      loadOrphanedDocumentSummary:
        params.loadOrphanedDocumentSummary ??
        (async (localId) =>
          documentSummaries.find((document) => document.id === localId) ??
          null),
      mergeDocumentSummary: () => undefined,
      nodes,
      onDocumentLinksChanged:
        params.onDocumentLinksChanged ?? (() => undefined),
      rulesContext,
      setLinkedContainerIdsForDocument: () => undefined,
    }),
  );

  return { moves, purges, view };
}

export function createDestroyedWorkerLoader() {
  const logged: unknown[] = [];
  let loads = 0;
  return {
    getLoadCount: () => loads,
    load: async (): Promise<never> => {
      loads += 1;
      throw new Error(DESTROYED_WORKER_ERROR_MESSAGE);
    },
    logError: (_message: string | Error, cause?: unknown) => {
      logged.push(cause);
    },
    logged,
  };
}

export async function expectDestroyedWorkerTeardownStaysLocal(params: {
  getLoadCount: () => number;
  logged: ReadonlyArray<unknown>;
  trigger: () => void;
}): Promise<void> {
  act(() => {
    params.trigger();
  });

  await waitFor(() => {
    expect(params.getLoadCount()).toBe(1);
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(params.logged).toEqual([]);
}
