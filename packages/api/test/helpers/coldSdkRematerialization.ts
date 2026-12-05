import {
  assertNoVoidedDocumentSyncUpdates,
  buildMaterializedContainerRekeyPlan,
  cacheReferencedPrincipalPolicies,
  validateDocumentSyncUpdateImports,
} from "@tearleads/client-sdk";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument as createLoroDocument,
  encodeVersionVector,
  exportUpdatesSince,
  getTextValue,
  getUpdateVersionVectors,
  importUpdates,
} from "@tearleads/loro";
import type { TestUser } from "@tearleads/test-utils";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type {
  DocumentCreateRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  isContainerWriterProjectionResponse,
  isDocumentCreateResponse,
  isDocumentSyncResponse,
  isDocumentWriterProjectionResponse,
  isPrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import { trustedResolver } from "./coldSdkIdentity";
import { createPagedColdPolicyWarmer } from "./pagedColdPolicyWarmer";
import { getPolicy } from "./principalPolicyReadFixtures";
import { withProjectionHistoryRecovery } from "./projectionHistoryRecovery";
import {
  projectionContainerQueryRequest,
  projectionDocumentQueryRequest,
  projectionRouteHistory,
} from "./projectionRouteHistory";
import { routeSdkCreateContainerWithMetadataDocumentResult } from "./routeSdkContainerCreate";
import {
  createSdkRemoteDocument as createRemoteDocument,
  syncSdkRemoteDocument as syncRemoteDocument,
} from "./sdkRemoteDocuments";
import {
  decodeServedContainerProjection,
  decodeServedDocumentProjection,
} from "./servedWriterProjection";

export { trustedResolver } from "./coldSdkIdentity";

export const COLD_DOCUMENT_TEXT = "cold login decrypts rotated group data";

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function requireJson(
  response: Response,
  label: string,
): Promise<unknown> {
  if (!response.ok) {
    throw new Error(`${label} failed: ${await response.text()}`);
  }
  return response.json();
}

export function createRouteSdkClient(token: string) {
  const primedDocumentProjections = new Map<string, unknown>();

  return createMockApiClient({
    ...projectionRouteHistory(token),
    createContainerWithMetadataDocumentResult: (request) =>
      routeSdkCreateContainerWithMetadataDocumentResult(token, request),
    createDocument: async (request: DocumentCreateRequest) => {
      const value = await requireJson(
        await routeApp.request("/documents", {
          method: "POST",
          headers: authHeaders(token),
          body: JSON.stringify(request),
        }),
        "document create",
      );
      if (!isDocumentCreateResponse(value)) {
        throw new Error("document create returned an invalid response");
      }
      return value;
    },
    getContainerWriterProjection: async (containerId: string) => {
      const value = decodeServedContainerProjection(
        await requireJson(
          await projectionContainerQueryRequest(containerId, token),
          "container writer projection",
        ),
      );
      if (!isContainerWriterProjectionResponse(value)) {
        throw new Error("container writer projection is invalid");
      }
      return value;
    },
    getCurrentPrincipalPolicy: async (
      principalType: "group" | "organization",
      principalId: string,
    ) => {
      const value = await requireJson(
        await getPolicy({ token }, principalType, principalId),
        "principal policy",
      );
      if (!isPrincipalPolicyBundleResponse(value)) {
        throw new Error("principal policy is invalid");
      }
      return value;
    },
    getDocumentWriterProjection: async (documentId: string) => {
      const primed = primedDocumentProjections.get(documentId);
      if (primed && isDocumentWriterProjectionResponse(primed)) {
        return primed;
      }
      const value = decodeServedDocumentProjection(
        await requireJson(
          await projectionDocumentQueryRequest(documentId, token),
          "document writer projection",
        ),
      );
      if (!isDocumentWriterProjectionResponse(value)) {
        throw new Error("document writer projection is invalid");
      }
      return value;
    },
    primeDocumentWriterProjection: (
      documentId: string,
      projection: unknown,
    ) => {
      primedDocumentProjections.set(documentId, projection);
    },
    syncDocument: async (documentId: string, request: DocumentSyncRequest) => {
      const value = await requireJson(
        await routeApp.request(`/documents/${documentId}/sync`, {
          method: "POST",
          headers: authHeaders(token),
          body: JSON.stringify(request),
        }),
        "document sync",
      );
      if (!isDocumentSyncResponse(value)) {
        throw new Error("document sync returned an invalid response");
      }
      return value;
    },
  });
}

export function documentAuthor(user: TestUser, organizationId: string) {
  return {
    organizationId,
    signerDeviceId: `signing-key:${user.fingerprint}`,
    signerKeyFingerprint: user.fingerprint,
    signerPrivateKey: user.signing.signingPrivateKey,
    signerUserId: user.userId,
  };
}

export function writerResolver(...users: readonly TestUser[]) {
  return async (input: {
    writerSigningKeyFingerprint: string;
    writerUserId: string;
  }) => {
    const match = users.find(
      (user) =>
        input.writerUserId === user.userId &&
        input.writerSigningKeyFingerprint === user.fingerprint,
    );
    return match ? match.signing.signingPublicKey : null;
  };
}

export async function createEncryptedColdDocument(input: {
  containerId: string;
  organizationId: string;
  owner: TestUser;
  knownUsers?: readonly TestUser[];
}): Promise<{ documentId: string; updateId: string }> {
  const { close, execSql } = await createTestExecSql(
    `api-cold-owner-${crypto.randomUUID()}`,
  );
  const apiClient = createRouteSdkClient(input.owner.token);
  const resolveTrustedUserIdentity = trustedResolver(
    input.owner,
    ...(input.knownUsers ?? []),
  );
  const warmReferencedPrincipalPolicies = withProjectionHistoryRecovery({
    apiClient,
    execSql,
    resolveTrustedUserIdentity,
    warmer: async (request: {
      organizationId: string;
      references: Parameters<
        typeof cacheReferencedPrincipalPolicies
      >[0]["references"];
    }) =>
      cacheReferencedPrincipalPolicies({
        execSql,
        currentPolicyReader: apiClient,
        organizationId: request.organizationId,
        references: request.references,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity,
      }),
  });

  try {
    const created = await createRemoteDocument({
      apiClient,
      author: documentAuthor(input.owner, input.organizationId),
      containerId: input.containerId,
      execSql,
      resolveProjectionUserKey: resolveTrustedUserIdentity,
      targetSecretKey: input.owner.userEncryptionKem.secretKey,
      warmReferencedPrincipalPolicies,
    });
    if (!created) {
      throw new Error("expected the SDK to create the cold-login document");
    }

    const updateId = crypto.randomUUID();
    const document = await createLoroDocument(`cold-owner-${updateId}`);
    const partialStartVersionVector = encodeVersionVector(document);
    document.getText("text").update(COLD_DOCUMENT_TEXT);
    const updateData = exportUpdatesSince(document, partialStartVersionVector);
    const vectors = getUpdateVersionVectors(updateData);
    const synced = await syncRemoteDocument({
      apiClient,
      author: documentAuthor(input.owner, input.organizationId),
      documentId: created.documentId,
      execSql,
      localVersionVector: null,
      pendingUpdates: [
        {
          id: updateId,
          partialEndVersionVector: vectors.partialEndVersionVector,
          partialStartVersionVector: vectors.partialStartVersionVector,
          updateData: bytesToBase64(updateData),
        },
      ],
      resolveProjectionUserKey: resolveTrustedUserIdentity,
      resolveWriterPublicKey: writerResolver(input.owner),
      targetSecretKey: input.owner.userEncryptionKem.secretKey,
      validateIncomingUpdates: ({ decryptedUpdates, response }) =>
        validateDocumentSyncUpdateImports({
          currentDocument: document,
          decryptedUpdates,
          responseUpdates: response.updates,
        }).then(assertNoVoidedDocumentSyncUpdates),
      warmReferencedPrincipalPolicies,
      writerProjection: created.writerProjection,
    });
    if (!synced?.settledPendingUpdateIds.includes(updateId)) {
      throw new Error("expected the SDK-authored update to reach the API");
    }

    return { documentId: created.documentId, updateId };
  } finally {
    close();
  }
}

export async function syncDocumentWithInlineRootRekey(input: {
  containerId: string;
  organizationId: string;
  owner: TestUser;
}) {
  const { close, execSql } = await createTestExecSql(
    `api-inline-rekey-${crypto.randomUUID()}`,
  );
  const apiClient = createRouteSdkClient(input.owner.token);
  const resolveTrustedUserIdentity = trustedResolver(input.owner);
  const warmReferencedPrincipalPolicies = withProjectionHistoryRecovery({
    apiClient,
    execSql,
    resolveTrustedUserIdentity,
    warmer: async (request: {
      organizationId: string;
      references: Parameters<
        typeof cacheReferencedPrincipalPolicies
      >[0]["references"];
    }) =>
      cacheReferencedPrincipalPolicies({
        execSql,
        currentPolicyReader: apiClient,
        organizationId: request.organizationId,
        references: request.references,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity,
      }),
  });

  try {
    const author = documentAuthor(input.owner, input.organizationId);
    const created = await createRemoteDocument({
      apiClient,
      author,
      containerId: input.containerId,
      execSql,
      resolveProjectionUserKey: resolveTrustedUserIdentity,
      targetSecretKey: input.owner.userEncryptionKem.secretKey,
      warmReferencedPrincipalPolicies,
    });
    if (!created) {
      throw new Error("expected the SDK to create the inline-rekey document");
    }

    const document = await createLoroDocument(
      `inline-rekey-${crypto.randomUUID()}`,
    );
    const partialStartVersionVector = encodeVersionVector(document);
    document.getText("text").update("inline rekey committed");
    const updateData = exportUpdatesSince(document, partialStartVersionVector);
    const vectors = getUpdateVersionVectors(updateData);
    let rekeyManifestHash: string | undefined;
    const synced = await syncRemoteDocument({
      apiClient,
      author,
      buildContainerRekeys: async (writerProjection, verification) => {
        const previousProjection =
          writerProjection.authorizingContainerPaths.find(
            (projection) => projection.containerId === input.containerId,
          );
        if (!previousProjection) {
          throw new Error("inline rekey target projection is missing");
        }
        const rekey = await buildMaterializedContainerRekeyPlan({
          author,
          execSql,
          ...verification,
          previousProjection: {
            ...previousProjection,
            policyEvidence: writerProjection.policyEvidence,
          },
          resolveProjectionUserKey: resolveTrustedUserIdentity,
          targetSecretKey: input.owner.userEncryptionKem.secretKey,
          warmReferencedPrincipalPolicies,
        });
        rekeyManifestHash = rekey.plan.manifestHash;
        return [rekey];
      },
      documentId: created.documentId,
      execSql,
      localVersionVector: null,
      pendingUpdates: [
        {
          id: crypto.randomUUID(),
          partialEndVersionVector: vectors.partialEndVersionVector,
          partialStartVersionVector: vectors.partialStartVersionVector,
          updateData: bytesToBase64(updateData),
        },
      ],
      resolveProjectionUserKey: resolveTrustedUserIdentity,
      resolveWriterPublicKey: writerResolver(input.owner),
      targetSecretKey: input.owner.userEncryptionKem.secretKey,
      validateIncomingUpdates: ({ decryptedUpdates, response }) =>
        validateDocumentSyncUpdateImports({
          currentDocument: document,
          decryptedUpdates,
          responseUpdates: response.updates,
        }).then(assertNoVoidedDocumentSyncUpdates),
      warmReferencedPrincipalPolicies,
      writerProjection: created.writerProjection,
    });
    if (!synced || !rekeyManifestHash) {
      throw new Error("expected the inline container rekey sync to succeed");
    }

    return {
      documentId: created.documentId,
      documentTargetHash: synced.plan.documentKekTargets.documentKeyTargetHash,
      rekeyManifestHash,
    };
  } finally {
    close();
  }
}

export async function coldRematerializeEncryptedDocument(input: {
  documentId: string;
  organizationId: string;
  owner: TestUser;
  reader: TestUser;
  knownUsers?: readonly TestUser[];
  apiClient?: ReturnType<typeof createRouteSdkClient>;
  pagedPolicies?: boolean;
}) {
  const { close, execSql } = await createTestExecSql(
    `api-cold-reader-${crypto.randomUUID()}`,
  );
  const apiClient = input.apiClient ?? createRouteSdkClient(input.reader.token);
  const resolveTrustedUserIdentity = trustedResolver(
    input.owner,
    input.reader,
    ...(input.knownUsers ?? []),
  );
  let policyFetchCount = 0;
  const fullBundleWarmer = async (request: {
    organizationId: string;
    references: Parameters<
      typeof cacheReferencedPrincipalPolicies
    >[0]["references"];
  }) =>
    cacheReferencedPrincipalPolicies({
      currentPolicyReader: {
        getCurrentPrincipalPolicy: async (principalType, principalId) => {
          policyFetchCount += 1;
          return apiClient.getCurrentPrincipalPolicy(
            principalType,
            principalId,
          );
        },
      },
      execSql,
      organizationId: request.organizationId,
      references: request.references,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity,
    });

  const paged = input.pagedPolicies
    ? createPagedColdPolicyWarmer({
        apiClient,
        execSql,
        resolveTrustedUserIdentity,
        onResolve: () => {
          policyFetchCount += 1;
        },
      })
    : undefined;
  const warmReferencedPrincipalPolicies =
    paged?.warmer ??
    withProjectionHistoryRecovery({
      apiClient,
      execSql,
      resolveTrustedUserIdentity,
      warmer: fullBundleWarmer,
    });
  try {
    const recovered = await createLoroDocument(
      `cold-reader-${crypto.randomUUID()}`,
    );
    const synced = await syncRemoteDocument({
      apiClient,
      author: documentAuthor(input.reader, input.organizationId),
      documentId: input.documentId,
      execSql,
      localVersionVector: null,
      resolveProjectionUserKey: resolveTrustedUserIdentity,
      resolveWriterPublicKey: writerResolver(
        input.owner,
        input.reader,
        ...(input.knownUsers ?? []),
      ),
      targetSecretKey: input.reader.userEncryptionKem.secretKey,
      validateIncomingUpdates: ({ decryptedUpdates, response }) =>
        validateDocumentSyncUpdateImports({
          currentDocument: recovered,
          decryptedUpdates,
          responseUpdates: response.updates,
        }).then(assertNoVoidedDocumentSyncUpdates),
      warmReferencedPrincipalPolicies,
    });
    if (!synced) {
      throw new Error("expected the cold SDK sync to succeed");
    }
    importUpdates(
      recovered,
      synced.decryptedUpdates.map((update) => update.updateData),
    );

    return {
      policyFetchCount,
      recoveredText: getTextValue(recovered),
      updateIds: synced.decryptedUpdates.map((update) => update.id),
    };
  } finally {
    paged?.dispose();
    close();
  }
}
