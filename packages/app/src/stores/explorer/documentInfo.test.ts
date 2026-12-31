import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type EngineClient,
  type EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import type * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import {
  documentInfoRefreshKey,
  subscribeDocumentSyncCompletions,
  useExplorerDocumentInfoLoader,
} from "./documentInfo";
import {
  loadEngineLocalDocumentInfo,
  useExplorerLocalDocumentInfoLoader,
} from "./documentInfoLocal";
import * as DocumentRuntime from "./documentRuntime";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

test("document info refreshes only for the selected document's latest relevant event", () => {
  const events = [
    {
      documentId: "document-1",
      id: "update-1",
      type: "document_update_created",
    },
    {
      documentId: "document-2",
      id: "update-2",
      type: "document_update_created",
    },
    {
      documentId: "document-1",
      id: "attachment-1",
      type: "blob_attachment_created",
    },
    {
      documentId: "document-1",
      id: "mutation-1",
      type: "document_mutation_created",
    },
  ];

  expect(documentInfoRefreshKey(events, "document-1")).toBe("mutation-1");
  expect(documentInfoRefreshKey(events, "document-2")).toBe("update-2");
  expect(documentInfoRefreshKey(events, "document-3")).toBe("");
  expect(documentInfoRefreshKey(events, null)).toBe("");
});

test("an unrelated event appended after a relevant event keeps its request generation", () => {
  const relevant = {
    documentId: "document-1",
    id: "update-1",
    type: "document_update_created",
  };

  expect(documentInfoRefreshKey([relevant], "document-1")).toBe("update-1");
  expect(
    documentInfoRefreshKey(
      [
        relevant,
        {
          documentId: "document-2",
          id: "update-2",
          type: "document_update_created",
        },
      ],
      "document-1",
    ),
  ).toBe("update-1");
});

test("a local document projection revision advances the request generation", () => {
  const events = [
    {
      documentId: "document-1",
      id: "update-1",
      type: "document_update_created",
    },
  ];

  expect(
    documentInfoRefreshKey(events, "document-1", "2026-07-14T12:00:00.000Z"),
  ).toBe("2026-07-14T12:00:00.000Z\u0000update-1");
  expect(
    documentInfoRefreshKey([], "document-1", "2026-07-14T12:00:01.000Z"),
  ).toBe("2026-07-14T12:00:01.000Z");
  expect(documentInfoRefreshKey([], "document-1", null, 3)).toBe(
    "\u0000sync:3",
  );
});

test("document sync completion emits only on a syncing-to-idle transition", () => {
  let listener: () => void = () => undefined;
  let syncing = false;
  let completions = 0;
  const unsubscribe = subscribeDocumentSyncCompletions(
    {
      getSnapshot: () => ({ syncing }),
      subscribe: (nextListener) => {
        listener = nextListener;
        return () => {
          listener = () => undefined;
        };
      },
    },
    () => {
      completions += 1;
    },
  );

  listener();
  syncing = true;
  listener();
  expect(completions).toBe(0);
  syncing = false;
  listener();
  listener();
  expect(completions).toBe(1);
  unsubscribe();
});

type EngineSyncState = Extract<
  EngineClientCommandResult,
  { kind: "documentSyncState" }
>["state"];

type LoadedDocument = NonNullable<
  Extract<EngineClientCommandResult, { kind: "documentSummary" }>["document"]
>;

const NOTE = {
  containerId: "ctr-1",
  documentKind: "note",
  localId: "loc-1",
  organizationId: "org-1",
  title: "Note",
};

const SYNCED_STATE: EngineSyncState = {
  category: null,
  lastError: null,
  pendingAttachmentBytes: 0,
  pendingAttachmentCount: 0,
  pendingUpdateCount: 0,
  refusalCode: null,
  status: "synced",
  syncFailureAttemptedAt: null,
};

function makeClient(
  documentId: string | null,
  syncState: EngineSyncState = SYNCED_STATE,
  dispatchedMethods: string[] = [],
  signedState: Pick<LoadedDocument, "accessStateHash" | "security"> = {
    accessStateHash: null,
  },
  rowBlame: Extract<
    EngineClientCommandResult,
    { kind: "documentBlame" }
  >["result"]["blame"]["rowBlame"] = [],
) {
  return createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatchedMethods.push(command.method);
      if (command.method === "loadDocumentSummary") {
        return {
          document: {
            ...NOTE,
            ...signedState,
            avatar: null,
            createdAt: "2026-12-21T00:00:00.000Z",
            documentId,
            effectiveAccessLevel: "admin",
            icon: null,
            updatedAt: "2026-12-21T00:00:00.000Z",
          },
          kind: "documentSummary",
        };
      }
      if (command.method === "loadDocumentSyncState") {
        return { kind: "documentSyncState", state: syncState };
      }
      if (command.method === "listBlobInfo") {
        return { kind: "blobInfoList", result: { rows: [], totalCount: 0 } };
      }
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return {
          kind: "documentFinalVoidUpdateIds",
          updateIds: ["upd-void-1", "upd-void-2"],
        };
      }
      if (command.method === "listDocumentAttribution") {
        return {
          kind: "documentAttribution",
          result: {
            attachmentEvents: [],
            contributors: [],
            linkEvents: [],
            localId: "loc-1",
            peerWriters: {},
            spans: [],
          },
        };
      }
      if (command.method === "inspectDocumentBlame") {
        return {
          kind: "documentBlame",
          result: {
            blame: {
              contributors: [],
              documentKind: "note",
              fieldBlame: [],
              rowBlame,
              textBlame: null,
            },
            localId: "loc-1",
            stopCount: 0,
            stopIndex: 0,
          },
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;
}

test("loadEngineLocalDocumentInfo reports voidUpdateCount for synced docs and skips lookup for local-only docs", async () => {
  const dispatchedMethods: string[] = [];
  const synced = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1", SYNCED_STATE, dispatchedMethods),
    "loc-1",
  );
  expect(synced.local.voidUpdateCount).toBe(2);
  expect(dispatchedMethods).toContain("listDocumentFinalVoidUpdateIds");

  dispatchedMethods.length = 0;
  const localOnly = await loadEngineLocalDocumentInfo(
    makeClient(null, SYNCED_STATE, dispatchedMethods),
    "loc-1",
  );
  expect(localOnly.local.voidUpdateCount).toBe(0);
  expect(dispatchedMethods).not.toContain("listDocumentFinalVoidUpdateIds");
});

test("a document's info says when its text was last refused", async () => {
  const refusal = {
    syncFailureAttemptedAt: "2026-12-21T01:00:00.000Z",
    syncFailureCode: "write_access_denied",
    syncFailureMessage: "Write access was lost",
  };
  const client = makeClient("srv-doc-1", {
    ...SYNCED_STATE,
    category: "access-lost",
    lastError: refusal.syncFailureMessage,
    pendingUpdateCount: 1,
    refusalCode: refusal.syncFailureCode,
    status: "blocked",
    syncFailureAttemptedAt: refusal.syncFailureAttemptedAt,
  });
  const { local } = await loadEngineLocalDocumentInfo(client, "loc-1");
  expect(local).toMatchObject(refusal);

  const settled = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1"),
    "loc-1",
  );
  expect(settled.local.syncFailureAttemptedAt).toBeNull();
});

test("a document's info holds the security values that the engine sent", async () => {
  const security = {
    accessEpoch: 3,
    lastCommitLsn: "0/7",
    peerPreemptionCount: 2,
  };
  const known = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1", SYNCED_STATE, [], {
      accessStateHash: "state-hash",
      security,
    }),
    "loc-1",
  );
  expect(known.local).toMatchObject({
    ...security,
    accessStateHash: "state-hash",
  });

  // A synced document whose signed state has not been read yet: no value is made up.
  const unknown = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1"),
    "loc-1",
  );
  expect(unknown.local).toMatchObject({
    accessEpoch: null,
    accessStateHash: null,
    lastCommitLsn: null,
    peerPreemptionCount: 0,
  });
});

function renderDocumentInfoLoader(input: {
  readonly answer?: Readonly<Record<string, unknown>>;
  readonly documentId?: string | null;
  readonly online?: boolean;
  readonly remoteError?: Error;
}) {
  const dispatched: Array<string> = [];
  const baseClient = makeClient(input.documentId ?? "srv-doc-1");
  const engineClient = {
    dispatch: async (command: { readonly method: string }) => {
      dispatched.push(command.method);
      if (command.method === "remoteContainerMutation") {
        if (input.remoteError) throw input.remoteError;
        return {
          kind: "syncStatus",
          status: {
            effects: [],
            lastWorkflowResult: {
              kind: "remoteContainerMutation",
              operation: "readDocumentAccess",
              requestId: 1,
              ...input.answer,
            },
          },
        };
      }
      return baseClient.dispatch(
        command as Parameters<EngineClient["dispatch"]>[0],
      );
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  activeSpies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engineClient,
    ),
    spyOn(DocumentRuntime, "useExplorerDocumentLinks").mockReturnValue({
      openDocument: () => null,
    } as unknown as ReturnType<
      typeof DocumentRuntime.useExplorerDocumentLinks
    >),
  );
  const appData = {
    auth: { isAuthenticated: true },
    state: {
      domainScope: createDomainScope(),
      events: [],
      online: input.online ?? true,
    },
  } as unknown as Pick<TearleadsProvider.RuntimeSnapshot, "auth" | "state">;
  const view = renderHook(() =>
    useExplorerDocumentInfoLoader({
      appData,
      documentId: input.documentId ?? "srv-doc-1",
    }),
  );
  return { dispatched, load: view.result.current };
}

test("useExplorerDocumentInfoLoader reads verified document access and local SQLite attribution from the engine", async () => {
  const verifiedPayload: Record<string, unknown> = {
    activeAttachmentBindings: [
      { bindingId: "bind-1", blobId: "blob-1", slotId: "photo" },
    ],
    authorizingContainerPaths: [
      {
        containerId: "ctr-1",
        containerKeyEpoch: 2,
        containerKeyEpochId: "kek-2",
        leafManifestHash: "leaf-h",
        organizationId: "org-1",
        pathLength: 1,
      },
    ],
    contentKeyEpoch: 3,
    contentKeyTargetHash: "ck-hash",
    currentManifestHash: "doc-m-2",
    documentKeyTargetHash: "dk-hash",
    linkSetManifestHash: "doc-m-2",
    manifestEpoch: 2,
    previousManifestHash: "doc-m-1",
    referencedPrincipalCount: 0,
    status: "read",
  };
  for (const countKey of [
    "contentKeyTargetCount",
    "documentContainerManifestHistoryCount",
    "documentKekTargetCount",
    "documentManifestContainerPathCount",
    "documentManifestHistoryCount",
    "linkedContainerKeyEpochCount",
    "linkedContainerManifestCount",
  ]) {
    verifiedPayload[countKey] = 1;
  }
  const { dispatched, load } = renderDocumentInfoLoader({
    answer: { data: verifiedPayload, ok: true },
  });

  const info = await load("loc-1");
  expect(dispatched).toContain("remoteContainerMutation");
  expect(dispatched).toContain("listDocumentAttribution");
  expect(dispatched).toContain("inspectDocumentBlame");
  expect(info.attribution).not.toBeNull();
  expect(info.remoteInfo?.contentKeyEpoch).toBe(3);
  expect(info.remoteInfo?.activeAttachmentBindings).toEqual([
    { bindingId: "bind-1", blobId: "blob-1", slotId: "photo" },
  ]);
  expect(info.remoteInfo?.authorizingContainerPaths[0]?.containerId).toBe(
    "ctr-1",
  );
});

test("useExplorerDocumentInfoLoader fails closed on verification refusal and unavailable documents", async () => {
  const refused = renderDocumentInfoLoader({
    answer: { error: "[keying_refusal] rollback detected", ok: false },
  });
  await expect(refused.load("loc-1")).rejects.toThrow("rollback detected");

  const unavailable = renderDocumentInfoLoader({
    answer: { data: { status: "unavailable" }, ok: true },
  });
  await expect(unavailable.load("loc-1")).rejects.toThrow(
    "This document no longer exists, or you no longer have access to it.",
  );

  const offline = renderDocumentInfoLoader({
    answer: { data: { status: "unavailable" }, ok: true },
    online: false,
  });
  const localOnly = await offline.load("loc-1");
  expect(localOnly.remoteInfo).toBeNull();
  expect(offline.dispatched).not.toContain("remoteContainerMutation");
});

test("paused org sync degrades Get Info to local info and local-only loader skips remote reads", async () => {
  const midFlightPaused = renderDocumentInfoLoader({
    answer: {
      error: "sync is paused for document 'srv-doc-1'",
      errorCode: "org_sync_paused",
      ok: false,
    },
  });
  const midFlightInfo = await midFlightPaused.load("loc-1");
  expect(midFlightInfo.local.documentId).toBe("srv-doc-1");
  expect(midFlightInfo.remoteInfo).toBeNull();

  const preStartPaused = renderDocumentInfoLoader({
    remoteError: new Error(
      "[org_sync_paused] sync is paused for document 'srv-doc-1'",
    ),
  });
  const preStartInfo = await preStartPaused.load("loc-1");
  expect(preStartInfo.local.documentId).toBe("srv-doc-1");
  expect(preStartInfo.remoteInfo).toBeNull();

  const localView = renderHook(() => useExplorerLocalDocumentInfoLoader());
  const localInfo = await localView.result.current("loc-1");
  expect(localInfo.local.documentId).toBe("srv-doc-1");
  expect(localInfo.remoteInfo).toBeNull();
  expect(
    preStartPaused.dispatched.filter((m) => m === "remoteContainerMutation"),
  ).toHaveLength(1);
});

test("loadEngineLocalDocumentInfo maps populated and null rowBlame entries", async () => {
  const rows = [
    {
      createdBy: { writerKeyFingerprint: "fp-a", writerUserId: "alice" },
      fieldBlame: [
        {
          fieldKey: "title",
          writerKeyFingerprint: "fp-b",
          writerUserId: "bob",
        },
      ],
      rowId: "row-1",
      updatedBy: null,
    },
    { createdBy: null, fieldBlame: [], rowId: "row-2", updatedBy: null },
  ];
  const info = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1", SYNCED_STATE, [], { accessStateHash: null }, rows),
    "loc-1",
  );
  expect(info.attribution?.rowBlame).toEqual(rows);
});
