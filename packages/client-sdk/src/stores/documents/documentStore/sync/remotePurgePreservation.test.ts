import { expect, test } from "bun:test";
import { generateKemKeyPair, generateSigningKeyPair } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { defaultDocumentProjectorRegistry } from "../../../../data/documents/documentKinds";
import { createPendingUpdateFields } from "../../../../data/documents/documentSync";
import { deleteDocumentPlacements } from "../../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { createDomainScope } from "../../../../data/shared/domainScope";
import { createContainerDocumentQueriesFromRuntime } from "../../../../workflows/container-contents/documentQueries";
import {
  listPendingWrites,
  resetPendingWriteRetryState,
} from "../../../../workflows/container-contents/pendingWrites";
import {
  createDocumentSyncLoroWindow,
  type DocumentRecord,
  DocumentRecordRepository,
} from "../../../../workflows/documents";
import { createPrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import type { DocumentsRuntime } from "../../types";
import { noopDocumentStorePersistenceEffects } from "../documentStore.testFixtures";
import { relinkDocumentStore } from "../initialization/relinkDocumentStore";
import { canWriteDocument, createDocumentStoreState } from "../state";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";
import {
  deleteUpstreamDeletedDocument,
  requestRemoteDocumentSync,
} from "./syncRequest";

const T0 = "2026-12-05T00:00:00.000Z";

async function seedSyncedDocument(input: {
  dirty: boolean;
  documentId: string;
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
  localId: string;
}) {
  const { dirty, documentId, execSql, localId } = input;
  const doc = await createDocument(`purge-preserve-${localId}`);
  doc.getText("text").update("Synced line");
  const baseVersion = encodeVersionVector(doc);
  const record: DocumentRecord = {
    accessEpoch: 1,
    containerId: "folder-1",
    documentId,
    documentKind: "note",
    effectiveAccessLevel: "write",
    id: localId,
    snapshotEndVersion: baseVersion,
    text: "Synced line",
    title: "Synced line",
  };
  await sqlDocumentsPersistence.saveDocument(execSql, record, {
    updatedAt: T0,
  });
  await execSql(
    `UPDATE document_projection SET organization_id = 'org-1' WHERE local_id = ?`,
    [localId],
  );
  await sqlDocumentsPersistence.replaceHistoryCheckpoint(execSql, {
    coveredTailIds: [],
    endVersionVector: baseVersion,
    force: true,
    localId,
    snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
  });
  if (dirty) {
    doc.getText("text").update("Synced line + offline edits");
    const delta = exportUpdatesSince(doc, baseVersion);
    const pendingFields = createPendingUpdateFields(delta);
    if (!pendingFields) throw new Error("Expected pending update fields");
    await sqlDocumentsPersistence.enqueuePendingUpdate(execSql, {
      localId,
      ...pendingFields,
    });
  }
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const encapsulationKeyPair = generateKemKeyPair(new Uint8Array(64).fill(9));
  const logs: string[] = [];
  const runtime = {
    apiClient: {
      syncDocument: () => {
        throw new Error("Purged document must not invoke syncDocument");
      },
    },
    auth: { isAuthenticated: true, organizationId: "org-1", userId: "user-1" },
    crypto: {
      encapsulationKeyPair,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
    deleteDocumentPlacements,
    infra: {
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql,
    },
    principalPolicies: {
      createWarmer: () => async () => undefined,
    },
    resolveTrustedUserIdentity: async () => null,
    state: { domainScope: createDomainScope() },
    util: {
      isRemoteSyncBlocked: () => false,
      log: (message: string) => logs.push(message),
    },
  } as unknown as DocumentsRuntime;
  const state = createDocumentStoreState(
    localId,
    runtime,
    sqlDocumentsPersistence,
    noopDocumentStorePersistenceEffects,
    documentId,
  );
  state.doc = doc;
  state.initialized = true;
  state.record = record;
  state.snapshot = { ...state.snapshot, ready: true };
  const generation = captureDocumentStoreSyncGeneration(state, doc);
  if (!generation) throw new Error("Expected live sync generation");
  return { doc, encapsulationKeyPair, generation, logs, record, state };
}

test("verified remote purge wipes clean copies and preserves unsynced offline edits read-only in Recovery without re-syncing", async () => {
  const { close, execSql } = await createTestExecSql("remote-purge-preserve");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);

    // 1. Clean synced copy wipes completely and pins purge checkpoint.
    const clean = await seedSyncedDocument({
      dirty: false,
      documentId: "remote-clean",
      execSql,
      localId: "local-clean",
    });
    await deleteUpstreamDeletedDocument(
      clean.state,
      clean.generation,
      clean.record,
      "remote-clean",
      async (txExecSql) => {
        await new KeyingCheckpointRepository(
          txExecSql,
        ).advanceKeyingCheckpointsAtomically({
          access: [],
          documentPurgeCheckpoint: {
            documentId: "remote-clean",
            documentManifestHash: "manifest-clean",
            organizationId: "org-1",
            purgeEventHash: "purge-clean",
          },
          policies: [],
        });
      },
    );
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, "local-clean"),
    ).toBeNull();
    expect(
      await new KeyingCheckpointRepository(execSql).loadDocumentPurgeCheckpoint(
        "remote-clean",
      ),
    ).not.toBeNull();
    expect(clean.state.doc).toBeNull();

    // 2. Dirty copy with unsynced offline edits pins purge checkpoint and detaches into Recovery.
    const dirty = await seedSyncedDocument({
      dirty: true,
      documentId: "remote-dirty",
      execSql,
      localId: "local-dirty",
    });
    await execSql(
      `INSERT INTO document_search_content (local_id, title, body_text)
       VALUES ('local-dirty', 'Synced line', 'Synced line + offline edits')`,
    );
    await deleteUpstreamDeletedDocument(
      dirty.state,
      dirty.generation,
      dirty.record,
      "remote-dirty",
      async (txExecSql) => {
        await new KeyingCheckpointRepository(
          txExecSql,
        ).advanceKeyingCheckpointsAtomically({
          access: [],
          documentPurgeCheckpoint: {
            documentId: "remote-dirty",
            documentManifestHash: "manifest-dirty",
            organizationId: "org-1",
            purgeEventHash: "purge-dirty",
          },
          policies: [],
        });
      },
    );

    const preserved = await sqlDocumentsPersistence.loadDocument(
      execSql,
      "local-dirty",
    );
    expect(preserved).toMatchObject({
      containerId: null,
      documentId: "remote-dirty",
      syncFailureCode: "remotely_purged",
    });
    expect(
      await execSql(
        `SELECT container_id, organization_id FROM document_projection WHERE local_id = 'local-dirty'`,
      ),
    ).toEqual([{ container_id: null, organization_id: "org-1" }]);
    expect(
      await new KeyingCheckpointRepository(execSql).loadDocumentPurgeCheckpoint(
        "remote-dirty",
      ),
    ).not.toBeNull();
    expect(
      await execSql(
        `SELECT local_id FROM document_search_content WHERE local_id = 'local-dirty'`,
      ),
    ).toEqual([]);
    expect(canWriteDocument(dirty.state)).toBe(false);
    expect(dirty.state.snapshot.canWrite).toBe(false);

    // Retrying from Outgoing, clearing failure, or saving with clearSyncFailure must never clear `remotely_purged`.
    await resetPendingWriteRetryState(execSql, {
      localId: "local-dirty",
      namespace: null,
      objectKind: "document",
    });
    await new DocumentRecordRepository(execSql).clearDocumentSyncFailure({
      appKind: "documents",
      localId: "local-dirty",
    });
    if (!preserved) throw new Error("Expected preserved document");
    await sqlDocumentsPersistence.commitDocumentMutation(
      execSql,
      {
        acceptedPendingUpdateIds: [],
        clearSyncFailure: true,
        document: preserved,
        expectedRecord: preserved,
        settleAcceptedPendingOnConflict: false,
      },
      async () => undefined,
    );
    expect(
      await sqlDocumentsPersistence.loadDocument(execSql, "local-dirty"),
    ).toMatchObject({
      containerId: null,
      syncFailureCode: "remotely_purged",
    });

    // Appears in Recovery & surfaces blocked remotely_purged in sync state and Outgoing.
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    expect(await queries.loadDocumentSyncState("local-dirty")).toMatchObject({
      category: "access-lost",
      refusalCode: "remotely_purged",
      status: "blocked",
    });
    const pending = await listPendingWrites(execSql);
    expect(
      pending.find((item) => item.localId === "local-dirty"),
    ).toMatchObject({
      category: "access-lost",
      containerId: null,
      primaryRefusalCode: "remotely_purged",
      status: "blocked",
    });
    expect(
      await queries.loadOrphanedDocumentSummary({
        currentOrganizationId: "org-1",
        localId: "local-dirty",
      }),
    ).toMatchObject({ id: "local-dirty" });

    // Future sync attempts short-circuit without calling the network or logging unavailable author.
    const nextGen = captureDocumentStoreSyncGeneration(dirty.state, dirty.doc);
    if (!nextGen || !dirty.state.record) {
      throw new Error("Expected preserved state record");
    }
    dirty.logs.length = 0;
    const attempt = await requestRemoteDocumentSync({
      currentDoc: dirty.doc,
      currentRecord: dirty.state.record,
      encapsulationKeyPair: dirty.encapsulationKeyPair,
      generation: nextGen,
      loroWindow: createDocumentSyncLoroWindow(),
      pendingUpdates: [],
      policyOperation: createPrincipalPolicyOperation(),
      state: dirty.state,
      unavailableWriterLogMessage: "unavailable",
    });
    expect(attempt).toBeNull();
    expect(dirty.logs).not.toContain("unavailable");
    // Relinking/moving a remotely_purged copy into a container must be refused.
    expect(
      await relinkDocumentStore(
        dirty.state,
        {
          accessEpoch: 1,
          containerId: "folder-1",
          documentId: "remote-dirty",
          localId: "local-dirty",
        },
        () => undefined,
      ),
    ).toBeNull();
    clean.doc.free();
    dirty.doc.free();
  } finally {
    close();
  }
});
