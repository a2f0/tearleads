import { spyOn } from "bun:test";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import {
  createMemoryBlobStore,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  initializeStoredDocumentKind,
  Tearleads,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import * as DatabaseProvider from "../../src/providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../src/providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../src/providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../src/providers/system-bootstrap/UserSystemContainersProvider";

async function seedRoadmapNote(execSql: ExecSql) {
  const doc = await createDocument("search-real-sdk-peer");
  try {
    initializeStoredDocumentKind(doc, "note");
    doc
      .getText("text")
      .insert(0, "Quarterly Roadmap\nShip hybrid search with SN994411");
    doc.commit();
    const version = encodeVersionVector(doc);
    await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      execSql,
      {
        accessEpoch: 1,
        containerId: "folder-root",
        documentId: null,
        documentKind: "note",
        id: "doc-roadmap",
        snapshotEndVersion: version,
        text: "Quarterly Roadmap",
        title: "Quarterly Roadmap",
      },
      {
        endVersionVector: version,
        snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
      },
      { updatedAt: "2026-01-02T00:00:00.000Z" },
      async () => undefined,
    );
  } finally {
    doc.free();
  }
}

/**
 * A real Tearleads SDK over an in-memory SQLite database, with one root
 * folder ("folder-root", named Home, in org-1) and optionally a note in it
 * ("doc-roadmap", titled Quarterly Roadmap, whose text holds SN994411). The
 * app's SDK, runtime, database, and bootstrap hooks are spied onto it, with
 * no user system containers unless given; the caller restores `spies` and
 * disposes `sdk` and `database`.
 */
export async function createRealSearchSdkFixture(
  dbName: string,
  options?: {
    readonly includeRoadmapDoc?: boolean;
    readonly userSystemContainers?:
      | ReadonlyArray<UserSystemContainer>
      | undefined;
  },
) {
  const database = await createTestExecSql(dbName);
  const execSql = database.execSql as ExecSql;
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: dbName },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  });
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await defaultDocumentsPersistence.ensureSchema(execSql);
  await defaultContainerContentsPersistence.saveContainer(
    execSql,
    {
      effectiveAccessLevel: "admin",
      icon: null,
      id: "folder-root",
      metadataDocumentId: null,
      name: "Home",
      organizationId: "org-1",
      parentId: null,
      systemSlot: null,
    },
    null,
    { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
  );
  if (options?.includeRoadmapDoc) {
    await seedRoadmapNote(execSql);
  }
  sdk.session.setContext({
    containerId: "folder-root",
    organizationId: "org-1",
  });
  sdk.deviceFirst
    .open()
    .view.updateRuntime(sdk.containerContents.workflowRuntime());

  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const runtimeInput = sdk.runtime.input();
  const runtimeSnapshot = {
    ...runtimeInput,
    auth: { ...runtimeInput.auth, authToken: null, organizationId: "org-1" },
    infra: { ...runtimeInput.infra, dbId: dbName, dbStatus: "ready" as const },
    util: {
      ...runtimeInput.util,
      logError: (message: string, error?: unknown) => {
        loggedErrors.push({ error, message });
      },
    },
  };
  const spies: Array<{ mockRestore: () => void }> = [
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      waitingForAnotherTab: false,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as unknown as ReturnType<
      typeof SystemBootstrapProvider.useSystemBootstrap
    >),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue(options?.userSystemContainers ?? []),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
      runtimeSnapshot as unknown as ReturnType<
        typeof TearleadsProvider.useTearleadsRuntime
      >,
    ),
  ];

  return { database, execSql, loggedErrors, sdk, spies };
}
