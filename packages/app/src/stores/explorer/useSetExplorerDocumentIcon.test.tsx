import { afterEach, describe, expect, test } from "bun:test";
import {
  type ContainerDocumentLinks,
  type ContainerDocumentQueries,
  createDomainScope,
  type DocumentMutationGuard,
  type DocumentStore,
  type DocumentSummary,
  type DomainScope,
  type OpenContainerDocumentInput,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useSetExplorerDocumentIcon } from "./useSetExplorerDocumentIcon";

afterEach(cleanup);

function createSummary(icon: string | null): DocumentSummary {
  return {
    containerId: "container-1",
    documentId: "document-1",
    documentKind: "note",
    icon,
    id: "local-1",
    title: "Note",
    updatedAt: "2026-06-20T10:00:00.000Z",
  };
}

function createHarness(options: {
  dbReady?: boolean;
  domainScope?: DomainScope;
  loadDocumentSummary?: (localId: string) => Promise<DocumentSummary | null>;
  setIcon?: (
    icon: string | null,
    guard?: DocumentMutationGuard,
  ) => Promise<boolean>;
}) {
  const openedInputs: OpenContainerDocumentInput[] = [];
  const mergedSummaries: DocumentSummary[] = [];
  let revisionBumps = 0;

  const store = {
    setIcon:
      options.setIcon ??
      (async (_icon: string | null, guard?: DocumentMutationGuard) =>
        guard?.stillCurrent?.() !== false),
  } as unknown as DocumentStore;

  const documentLinks = {
    openDocument: (input: OpenContainerDocumentInput) => {
      openedInputs.push(input);
      return store;
    },
  } as unknown as ContainerDocumentLinks;

  const documentQueries = {
    loadDocumentSummary:
      options.loadDocumentSummary ?? (async () => createSummary("star")),
  } as unknown as ContainerDocumentQueries;

  const initialProps = {
    bumpDocumentListRevision: () => {
      revisionBumps += 1;
    },
    dbReady: options.dbReady ?? true,
    documentLinks,
    documentQueries,
    domainScope: options.domainScope ?? createDomainScope(),
    mergeDocumentSummary: (summary: DocumentSummary) => {
      mergedSummaries.push(summary);
    },
  };

  const hook = renderHook((props) => useSetExplorerDocumentIcon(props), {
    initialProps,
  });

  return {
    getRevisionBumps: () => revisionBumps,
    hook,
    initialProps,
    mergedSummaries,
    openedInputs,
  };
}

describe("useSetExplorerDocumentIcon", () => {
  test("returns saved: false without opening a store when the database is not ready", async () => {
    const harness = createHarness({ dbReady: false });

    const result = await harness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "star",
      localId: "local-1",
    });

    expect(result).toEqual({ saved: false });
    expect(harness.openedInputs).toEqual([]);
    expect(harness.mergedSummaries).toEqual([]);
    expect(harness.getRevisionBumps()).toBe(0);
  });

  test("opens on-demand without creating missing docs, persists icon, merges summary, and bumps revision", async () => {
    const updatedSummary = createSummary("rocket-launch");
    const harness = createHarness({
      loadDocumentSummary: async () => updatedSummary,
    });

    const result = await harness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "rocket-launch",
      localId: "local-1",
    });

    expect(harness.openedInputs).toEqual([
      {
        containerId: "container-1",
        createIfMissing: false,
        documentId: "document-1",
        initialDocumentKind: "note",
        localId: "local-1",
        remoteSyncMode: "on-demand",
      },
    ]);
    expect(result).toEqual({
      icon: "rocket-launch",
      saved: true,
      summary: updatedSummary,
    });
    expect(harness.mergedSummaries).toEqual([updatedSummary]);
    expect(harness.getRevisionBumps()).toBe(1);
  });

  test("refuses via stillCurrent when domainScope changes while setIcon is pending", async () => {
    const pendingSetIcon = Promise.withResolvers<boolean>();
    let observedGuard: DocumentMutationGuard | undefined;
    const harness = createHarness({
      setIcon: async (_icon, guard) => {
        observedGuard = guard;
        return pendingSetIcon.promise;
      },
    });

    const inFlight = harness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "star",
      localId: "local-1",
    });

    expect(observedGuard?.stillCurrent?.()).toBe(true);
    harness.hook.rerender({
      ...harness.initialProps,
      domainScope: createDomainScope(),
    });
    expect(observedGuard?.stillCurrent?.()).toBe(false);

    pendingSetIcon.resolve(false);
    expect(await inFlight).toEqual({ saved: false });
    expect(harness.mergedSummaries).toEqual([]);
    expect(harness.getRevisionBumps()).toBe(0);
  });

  test("drops merge and revision bump when domainScope changes while loadDocumentSummary is in flight", async () => {
    const pendingSummary = Promise.withResolvers<DocumentSummary | null>();
    const harness = createHarness({
      loadDocumentSummary: () => pendingSummary.promise,
    });

    const inFlight = harness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "star",
      localId: "local-1",
    });

    await Promise.resolve();
    harness.hook.rerender({
      ...harness.initialProps,
      domainScope: createDomainScope(),
    });
    pendingSummary.resolve(createSummary("star"));

    expect(await inFlight).toEqual({ saved: false });
    expect(harness.mergedSummaries).toEqual([]);
    expect(harness.getRevisionBumps()).toBe(0);
  });

  test("returns saved: false when store.setIcon refuses or fails", async () => {
    let loadedSummary = false;
    const harness = createHarness({
      loadDocumentSummary: async () => {
        loadedSummary = true;
        return createSummary("star");
      },
      setIcon: async () => false,
    });

    const result = await harness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "star",
      localId: "local-1",
    });

    expect(result).toEqual({ saved: false });
    expect(loadedSummary).toBe(false);
    expect(harness.mergedSummaries).toEqual([]);
    expect(harness.getRevisionBumps()).toBe(0);
  });

  test("treats summary refresh as best effort when setIcon succeeded but summary read returns null or throws", async () => {
    const nullHarness = createHarness({
      loadDocumentSummary: async () => null,
    });
    const nullResult = await nullHarness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: "star",
      localId: "local-1",
    });
    expect(nullResult).toEqual({ icon: "star", saved: true, summary: null });
    expect(nullHarness.mergedSummaries).toEqual([]);
    expect(nullHarness.getRevisionBumps()).toBe(1);

    const throwHarness = createHarness({
      loadDocumentSummary: async () => {
        throw new Error("transient sqlite read error");
      },
    });
    const throwResult = await throwHarness.hook.result.current({
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      icon: null,
      localId: "local-1",
    });
    expect(throwResult).toEqual({ icon: null, saved: true, summary: null });
    expect(throwHarness.mergedSummaries).toEqual([]);
    expect(throwHarness.getRevisionBumps()).toBe(1);
  });
});
