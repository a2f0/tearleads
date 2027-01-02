import { afterEach, expect, test } from "bun:test";
import type { ContainerDocumentQueries } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { DESTROYED_WORKER_ERROR_MESSAGE } from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";
import {
  useExplorerNodesWithOrphanedDocuments,
  useExplorerRecoveryNodes,
} from "./useExplorerOrphanedDocuments";

afterEach(() => cleanup());

test("the Explorer adds recovery only while the active scope has orphans", async () => {
  const calls: Array<string | null> = [];
  const documentQueries = {
    hasOrphanedDocuments: async ({
      currentOrganizationId,
    }: {
      currentOrganizationId: string | null;
    }) => {
      calls.push(currentOrganizationId);
      return currentOrganizationId === "org-1";
    },
  } as unknown as ContainerDocumentQueries;
  const view = renderHook(
    ({ organizationId }: { organizationId: string | null }) =>
      useExplorerNodesWithOrphanedDocuments({
        dbReady: true,
        documentLinkProjectionVersion: 0,
        documentListRevision: 0,
        documentQueries,
        logError: () => undefined,
        nodes: [],
        organizationId,
        ready: true,
      }),
    { initialProps: { organizationId: "org-1" } },
  );

  expect(view.result.current).toEqual([]);
  await waitFor(() => {
    expect(view.result.current.map((node) => node.id)).toEqual([
      EXPLORER_ORPHANED_DOCUMENTS_ID,
    ]);
  });

  view.rerender({ organizationId: "org-2" });
  expect(view.result.current).toEqual([]);
  await waitFor(() => expect(calls).toEqual(["org-1", "org-2"]));
  expect(view.result.current).toEqual([]);
});

test("the Explorer logs an orphan visibility query failure", async () => {
  const failure = new Error("query failed");
  const logged: Array<[string, unknown]> = [];
  const documentQueries = {
    hasOrphanedDocuments: async () => {
      throw failure;
    },
  } as unknown as ContainerDocumentQueries;
  const view = renderHook(() =>
    useExplorerNodesWithOrphanedDocuments({
      dbReady: true,
      documentLinkProjectionVersion: 0,
      documentListRevision: 0,
      documentQueries,
      logError: (message, cause) => logged.push([message, cause]),
      nodes: [],
      organizationId: "org-1",
      ready: true,
    }),
  );

  await waitFor(() => {
    expect(logged).toEqual([
      ["Failed to check for orphaned documents", failure],
    ]);
  });
  expect(view.result.current).toEqual([]);
});

/** Recovery for an organization whose query the test answers when it likes. */
function renderPendingRecovery(organizationId: string) {
  const answers = new Map<string | null, PromiseWithResolvers<boolean>>();
  const logged: unknown[] = [];
  const documentQueries = {
    hasOrphanedDocuments: ({
      currentOrganizationId,
    }: {
      currentOrganizationId: string | null;
    }) => {
      const answer = Promise.withResolvers<boolean>();
      answers.set(currentOrganizationId, answer);
      return answer.promise;
    },
  } as unknown as ContainerDocumentQueries;
  const view = renderHook(
    (props: { organizationId: string }) =>
      useExplorerNodesWithOrphanedDocuments({
        dbReady: true,
        documentLinkProjectionVersion: 0,
        documentListRevision: 0,
        documentQueries,
        logError: (_message, cause) => logged.push(cause),
        nodes: [],
        organizationId: props.organizationId,
        ready: true,
      }),
    { initialProps: { organizationId } },
  );
  const settle = (id: string, answer: boolean | Error) =>
    act(async () => {
      const pending = answers.get(id);
      if (!pending) throw new Error(`No query for ${id}`);
      if (answer instanceof Error) pending.reject(answer);
      else pending.resolve(answer);
      await Bun.sleep(0);
    });
  return { logged, settle, view };
}

test("a late answer for an earlier organization changes nothing", async () => {
  const { settle, view } = renderPendingRecovery("org-1");
  view.rerender({ organizationId: "org-2" });
  await settle("org-2", true);
  expect(view.result.current).toHaveLength(1);

  await settle("org-1", false);
  expect(view.result.current).toHaveLength(1);
});

test("only a failure that the viewer still waits for, and can act on, is logged", async () => {
  const failure = new Error("query failed");
  const replaced = renderPendingRecovery("org-1");
  replaced.view.rerender({ organizationId: "org-2" });
  await replaced.settle("org-1", failure);
  expect(replaced.logged).toEqual([]);
  await replaced.settle("org-2", failure);
  expect(replaced.logged).toEqual([failure]);

  const closing = renderPendingRecovery("org-1");
  await closing.settle("org-1", new Error(DESTROYED_WORKER_ERROR_MESSAGE));
  expect(closing.logged).toEqual([]);
  expect(closing.view.result.current).toEqual([]);
});

test("a local folder with a missing parent makes Recovery reachable", async () => {
  const documentQueries = {
    hasOrphanedDocuments: async () => false,
  } as unknown as ContainerDocumentQueries;
  const node = {
    id: "local",
    organizationId: "org",
    parentId: "missing",
    metadataDocumentId: null,
    name: "Local",
    kind: "container" as const,
    syncState: {
      category: null,
      pendingUpdateCount: 0,
      pendingAttachmentCount: 0,
      pendingAttachmentBytes: 0,
      lastError: null,
      refusalCode: null,
      status: "local-only" as const,
    },
  };
  const view = renderHook(() =>
    useExplorerNodesWithOrphanedDocuments({
      dbReady: true,
      documentLinkProjectionVersion: 0,
      documentListRevision: 0,
      documentQueries,
      logError: () => undefined,
      nodes: [node],
      organizationId: "org",
      ready: true,
    }),
  );
  expect(view.result.current.map((item) => item.id)).toContain(
    EXPLORER_ORPHANED_DOCUMENTS_ID,
  );
  await waitFor(() => expect(view.result.current).toHaveLength(2));
});

test("useExplorerRecoveryNodes reports the maximum of summary totalCount and local orphan folder count", async () => {
  const documentQueries = {
    getRecoverySummary: async () => ({
      activeOrgItemCount: 2,
      detachedOrgItemCount: 1,
      noticeCount: 1,
      orphanedDocumentCount: 2,
      pendingFolderMoveCount: 0,
      retainedFolderCount: 1,
      totalCount: 4,
    }),
    hasOrphanedDocuments: async () => true,
  } as unknown as ContainerDocumentQueries;

  const { result } = renderHook(() =>
    useExplorerRecoveryNodes({
      accessibleOrganizationIds: ["org-1"],
      dbReady: true,
      documentLinkProjectionVersion: 0,
      documentListRevision: 0,
      documentQueries,
      logError: () => undefined,
      nodes: [],
      organizationId: "org-1",
      ready: true,
    }),
  );

  await waitFor(() => expect(result.current.recoveryCount).toBe(4));
  expect(result.current.recoverySummary.detachedOrgItemCount).toBe(1);
  expect(result.current.nodes.map((n) => n.id)).toContain(
    EXPLORER_ORPHANED_DOCUMENTS_ID,
  );
});
