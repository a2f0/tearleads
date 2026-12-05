import type { DocumentPurgeResponse } from "@tearleads/validators/response";
import type { StoredDocumentKind } from "../../../data/documents/documentKinds";
import type { ProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";
import { rethrowProjectionVerificationCancelled } from "../../../data/keyingProjectionVerification/types";
import {
  deleteDocumentPlacements,
  hasActiveDocumentLinksInTransaction,
} from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";

export { deleteDocumentPlacements, hasActiveDocumentLinksInTransaction };

import { errorMessage } from "../../../data/shared/errorMessage";
import { reportAndRethrowKeyingVerificationError } from "../../../data/shared/securityIncidents";
import {
  type DocumentsPersistence,
  defaultDocumentsPersistence,
  deletePersistedDocument,
  RemoteDocumentService,
  type RemoteDocumentServiceApi,
  reclaimDocumentOrphanBlobs,
  resolveDocumentCreateAuthor,
} from "../../documents";
import { ensureDocumentClientProjectionTables } from "../../documents/persistence";
import type { SubtreePurgeRoot } from "../../documents/purge/subtreePurgeScope";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../shared/runtimeInput";

import type { ContainerContentsWorkflowRuntime } from "../runtime";

type DocumentPurgeResult =
  | DocumentPurgeResponse
  | {
      readonly documentId: string;
      readonly purgedAt: string;
      readonly reclaimedBlobStorageKeys: readonly string[];
    }
  | null;

interface ContainerDocumentPurgeRuntime
  extends Pick<
    ContainerContentsWorkflowRuntime,
    | "auth"
    | "crypto"
    | "infra"
    | "principalPolicies"
    | "resolveTrustedUserIdentity"
    | "state"
    | "util"
  > {
  apiClient: RemoteDocumentServiceApi;
}

interface PurgeRemoteContainerDocumentInput {
  beforeSubmit?: (() => Promise<boolean>) | undefined;
  documentId: string;
  expectedSubtreeRoot?: SubtreePurgeRoot | undefined;
  stillCurrent?: (() => boolean) | undefined;
  documentKind: StoredDocumentKind;
  noteId: string;
  persistence?: DocumentsPersistence | undefined;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  runtime: ContainerDocumentPurgeRuntime;
}

async function deleteAbsentDocumentState(input: {
  readonly commitPurgeProof: (
    transactionExecSql: ContainerDocumentPurgeRuntime["infra"]["execSql"],
  ) => Promise<void>;
  readonly documentId: string;
  readonly documentKind: StoredDocumentKind;
  readonly noteId: string;
  readonly persistence: DocumentsPersistence;
  readonly runtime: ContainerDocumentPurgeRuntime;
}): Promise<boolean> {
  return input.persistence.deleteDocumentSideRowsIfAbsent(
    input.runtime.infra.execSql,
    input.noteId,
    input.documentId,
    async (transactionExecSql) => {
      await input.runtime.infra.documentProjectors.deleteStoredDocumentClientProjection(
        {
          documentKind: input.documentKind,
          execSql: transactionExecSql,
          localId: input.noteId,
        },
      );
      await input.commitPurgeProof(transactionExecSql);
    },
    deleteDocumentPlacements,
  );
}

async function commitVerifiedDocumentPurge(input: {
  readonly commitPurgeProof: (
    transactionExecSql: ContainerDocumentPurgeRuntime["infra"]["execSql"],
  ) => Promise<void>;
  readonly documentId: string;
  readonly documentKind: StoredDocumentKind;
  readonly noteId: string;
  readonly persistence: DocumentsPersistence;
  readonly runtime: ContainerDocumentPurgeRuntime;
}): Promise<boolean> {
  await input.persistence.ensureSchema(input.runtime.infra.execSql);
  await ensureDocumentClientProjectionTables({
    documentProjectors: input.runtime.infra.documentProjectors,
    execSql: input.runtime.infra.execSql,
  });
  const expectedRecord = await input.persistence.loadDocument(
    input.runtime.infra.execSql,
    input.noteId,
  );
  if (expectedRecord && expectedRecord.documentId !== input.documentId) {
    throw new Error(
      "Local document identity changed while its remote purge was committing",
    );
  }
  const deleted = expectedRecord
    ? await deletePersistedDocument({
        beforeDeleteInTransaction: input.commitPurgeProof,
        deleteDocumentPlacements,
        documentProjectors: input.runtime.infra.documentProjectors,
        execSql: input.runtime.infra.execSql,
        expectedRecord,
        localId: input.noteId,
        persistence: input.persistence,
      })
    : await deleteAbsentDocumentState(input);
  if (!deleted) {
    throw new Error(
      "Local document state changed while its remote purge was committing",
    );
  }
  return true;
}

export async function purgeRemoteContainerDocument(
  input: PurgeRemoteContainerDocumentInput,
): Promise<DocumentPurgeResult> {
  const { documentId, noteId, runtime } = input;
  const persistence = input.persistence ?? defaultDocumentsPersistence;
  try {
    const author = resolveDocumentCreateAuthor(runtime);
    if (!author) {
      runtime.util.log(
        `Container contents: failed to purge note ${noteId} because the local signing context is unavailable`,
      );
      return null;
    }
    let deleted = false;
    const remoteDocuments = new RemoteDocumentService({
      api: runtime.apiClient,
      encapsulationSecretKey: unwrapSecretKeysFromRuntimeCrypto(runtime.crypto),
      execSql: runtime.infra.execSql,
    });
    const response = await remoteDocuments.purgeRemoteDocument({
      beforeSubmit: input.beforeSubmit,
      author,
      documentId,
      expectedSubtreeRoot: input.expectedSubtreeRoot,
      stillCurrent: input.stillCurrent,
      onVerifiedPurge: async ({ commitPurgeProof }) => {
        deleted = await commitVerifiedDocumentPurge({
          commitPurgeProof,
          documentId,
          documentKind: input.documentKind,
          noteId,
          persistence,
          runtime,
        });
      },
      resolveProjectionUserKey: input.resolveProjectionUserKey,
      warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer(),
    });
    if (!response) {
      runtime.util.log(
        `Container contents: failed to purge note ${noteId} (document ${documentId})`,
      );
      return null;
    }
    if (deleted) {
      void reclaimDocumentOrphanBlobs(runtime, persistence);
    }
    runtime.util.log(
      `Container contents: purged note ${noteId} (document ${documentId})`,
    );
    return response;
  } catch (error) {
    // A cancelled verification is neither a failure nor a completed purge; the
    // caller that owns the generation decides what to do with it.
    rethrowProjectionVerificationCancelled(error);
    await reportAndRethrowKeyingVerificationError(
      error,
      runtime.util.reportSecurityIncident,
      {
        objectId: documentId,
        objectKind: "document",
        operation: "document.purge",
      },
    );
    runtime.util.log(
      `Container contents: failed to purge note ${noteId} (document ${documentId}): ${errorMessage(error)}`,
    );
    return null;
  }
}

interface ContainerDocumentLocalPurgeRuntime
  extends Pick<ContainerContentsWorkflowRuntime, "infra" | "util"> {}

export async function purgeLocalContainerDocument(input: {
  beforeDeleteInTransaction?: Parameters<
    typeof deletePersistedDocument
  >[0]["beforeDeleteInTransaction"];
  noteId: string;
  expectedContainerId?: string | null | undefined;
  persistence?: DocumentsPersistence | undefined;
  runtime: ContainerDocumentLocalPurgeRuntime;
}): Promise<DocumentPurgeResult> {
  const { noteId, runtime } = input;
  const persistence = input.persistence ?? defaultDocumentsPersistence;
  try {
    await persistence.ensureSchema(runtime.infra.execSql);
    const expectedRecord = await persistence.loadDocument(
      runtime.infra.execSql,
      noteId,
    );
    if (
      !expectedRecord ||
      expectedRecord.documentId !== null ||
      (input.expectedContainerId !== undefined &&
        expectedRecord.containerId !== input.expectedContainerId)
    ) {
      runtime.util.log(
        `Container contents: local-only purge refused for note ${noteId} because it is absent or remote-backed`,
      );
      return null;
    }
    const deleted = await deletePersistedDocument({
      beforeDeleteInTransaction: input.beforeDeleteInTransaction,
      deleteDocumentPlacements,
      documentProjectors: runtime.infra.documentProjectors,
      execSql: runtime.infra.execSql,
      expectedRecord,
      localId: noteId,
      persistence,
    });
    if (!deleted) {
      runtime.util.log(
        `Container contents: local-only purge refused for note ${noteId} because its identity changed`,
      );
      return null;
    }
    if (deleted) {
      void reclaimDocumentOrphanBlobs(runtime, persistence);
    }
    runtime.util.log(`Container contents: purged local-only note ${noteId}`);
    return {
      documentId: noteId,
      purgedAt: new Date().toISOString(),
      reclaimedBlobStorageKeys: [],
    };
  } catch (error) {
    runtime.util.log(
      `Container contents: failed to purge local-only note ${noteId}: ${errorMessage(error)}`,
    );
    return null;
  }
}
