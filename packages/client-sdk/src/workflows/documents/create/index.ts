import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { assertContainerAuthorAccess } from "../../../data/containers/shared/authorAccess";
import { buildDocumentCreatePlan } from "../../../data/documents/shared/events";
import { wrapDocumentContentKeyForCreate } from "../../../data/documents/shared/projection";
import type { ProjectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { deriveDocumentContentKeyCommitment } from "../../../data/documents/shared/sync/contentKeyCommitment";
import type {
  DocumentCreateAuthor,
  MaterializedDocumentCreatePlan,
} from "../../../data/documents/shared/types";
import { collectContainerWriterProjectionPrincipalPolicies } from "../../../data/keyingProjectionVerification";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";

export async function buildMaterializedDocumentCreatePlan(
  input: {
    author: DocumentCreateAuthor;
    containerProjection: ContainerWriterProjectionResponse;
    contentKey?: Uint8Array | undefined;
    contentKeyEpoch?: number | undefined;
    documentId?: string | undefined;
    eventId?: string | undefined;
    execSql?: ExecSql | undefined;
    knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
    persistVerificationCheckpoints?: boolean | undefined;
    signedAt?: string | undefined;
    targetSecretKey: UnwrapSecretKey;
  } & ProjectionVerificationOptions,
): Promise<MaterializedDocumentCreatePlan> {
  const contentKey =
    input.contentKey ?? crypto.getRandomValues(new Uint8Array(32));
  if (contentKey.byteLength !== 32) {
    throw new Error("Document content key must be 32 bytes");
  }
  // Resolved before wrapping: each envelope is sealed to its document and
  // content-key epoch.
  const documentId = input.documentId ?? crypto.randomUUID();
  const contentKeyEpoch = input.contentKeyEpoch ?? 1;
  const targetEnvelopes = await wrapDocumentContentKeyForCreate({
    contentKey,
    contentKeyEpoch,
    documentId,
    execSql: input.execSql,
    knownContainerKeks: input.knownContainerKeks,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    projection: input.containerProjection,
    secretKey: input.targetSecretKey,
    ...projectionVerificationOptions(input),
  });
  if (input.resolveProjectionUserKey) {
    const principalPolicies =
      await collectContainerWriterProjectionPrincipalPolicies({
        ...projectionVerificationOptions(input),
        execSql: input.execSql,
        openPrincipalPolicyBundleReader,
        projection: input.containerProjection,
        resolveUserKey: input.resolveProjectionUserKey,
      });
    assertContainerAuthorAccess({
      // Document signing derives its organization from the verified target.
      author: {
        ...input.author,
        organizationId: input.containerProjection.organizationId,
      },
      projection: input.containerProjection,
      principalPolicies,
      minimumAccess: "write",
    });
  }
  // The explicit local-trust variant builds provisioning artifacts before
  // their new principal policies exist remotely; remote creates cannot use it.
  const plan = await buildDocumentCreatePlan({
    author: input.author,
    containerProjection: input.containerProjection,
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey,
      contentKeyEpoch,
      documentId,
    }),
    contentKeyEpoch,
    documentId,
    ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
    ...(input.signedAt === undefined ? {} : { signedAt: input.signedAt }),
    targetEnvelopes,
  });

  return {
    contentKey,
    plan,
  };
}

export { documentWriterProjectionFromCreateResponse } from "./createProjection";
