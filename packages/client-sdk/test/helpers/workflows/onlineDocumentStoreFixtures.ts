import { createMemoryBlobStore } from "../../../src/data/blobs/memoryBlobStore";
import { defaultDocumentProjectorRegistry } from "../../../src/data/documents/documentKinds";
import { deleteDocumentPlacements } from "../../../src/data/persistence/container-contents/documentContainerProjectionPersistence";
import { createDomainScope } from "../../../src/data/shared/domainScope";
import {
  createDocumentsWorkflowRuntime,
  type DocumentsWorkflowRuntime,
} from "../../../src/workflows/documents";
import type { createMaterializedSyncFixture } from "./materializedSyncFixture";

type MaterializedSyncFixture = Awaited<
  ReturnType<typeof createMaterializedSyncFixture>
>;

/** An online, signed-in documents runtime for the fixture's author. */
export function createOnlineDocumentsRuntime(input: {
  readonly apiClient: DocumentsWorkflowRuntime["apiClient"];
  readonly blobStore?: DocumentsWorkflowRuntime["infra"]["blobStore"];
  readonly execSql: DocumentsWorkflowRuntime["infra"]["execSql"];
  readonly fixture: MaterializedSyncFixture;
}): DocumentsWorkflowRuntime {
  const { fixture } = input;
  return createDocumentsWorkflowRuntime({
    apiClient: input.apiClient,
    auth: {
      isAuthenticated: true,
      organizationId: fixture.author.organizationId,
      userId: fixture.author.signerUserId,
    },
    crypto: {
      encapsulationKeyPair: {
        publicKey: fixture.publicKey,
        secretKey: fixture.secretKey,
      },
      signingFingerprint: fixture.author.signerKeyFingerprint,
      signingKeyPair: {
        signingPrivateKey: fixture.author.signerPrivateKey,
        signingPublicKey: fixture.signingPublicKey,
      },
    },
    deleteDocumentPlacements,
    infra: {
      blobStore: input.blobStore ?? createMemoryBlobStore(),
      dbStatus: "ready",
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: input.execSql,
    },
    resolveTrustedUserIdentity: fixture.resolveProjectionUserKey,
    state: {
      containerId: fixture.projection.containerId,
      domainScope: createDomainScope(),
      events: [],
      online: true,
    },
    util: {
      log: () => {},
      reportSecurityIncident: async () => undefined,
    },
  });
}
