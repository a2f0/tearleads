import {
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import { createContainerWriterProjectionFixture } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWireResponse,
  BlobAttachmentSummary,
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { contentKeyTargetReference } from "../../../src/data/blobs/attachments/readers";
import { DOCUMENTS_APP_KIND } from "../../../src/data/documents/documentConstants";
import type { DocumentLinkSetMutationFailure } from "../../../src/data/documents/shared/types";
import { ensureDocumentsSchema } from "../../../src/data/persistence/documents/internal/ensureDocumentsSchema";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "../../../src/data/sqlite/schema/documentAttachmentSchema";
import { documents } from "../../../src/data/sqlite/schema/documentRecordSchema";
import { getClientSQLitePersistenceRuntime } from "../../../src/data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { buildMaterializedDocumentCreatePlan } from "../../../src/workflows/documents/create";
import { buildMaterializedDocumentLinkSetMutationPlan } from "../../../src/workflows/documents/linkSet";
import {
  createAuthor,
  createLinkSetResponseFromRequest,
  createResponse,
  writerProjectionEvidence,
} from "../data/documentFixtures";
import { createTestTrustedUserIdentityResolver } from "../data/trustedUserIdentity";

/** The writer projection serving `response` through `paths`. */
function servedWriterProjection(
  response: {
    readonly accessManifest: DocumentWriterProjectionResponse["documentManifest"];
    readonly contentKeyBundle: DocumentWriterProjectionResponse["contentKeyBundle"];
    readonly documentKekTargets: DocumentWriterProjectionResponse["documentKekTargets"];
    readonly id: string;
  },
  paths: ContainerWriterProjectionResponse[],
  documentManifestHistory: AccessManifestBundleWireResponse[],
): DocumentWriterProjectionResponse {
  return {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: paths,
    contentKeyBundle: response.contentKeyBundle,
    ...writerProjectionEvidence(paths, documentManifestHistory),
    documentId: response.id,
    documentKekTargets: response.documentKekTargets,
    documentManifest: response.accessManifest,
  };
}

/**
 * A document created under a root container, and a sibling destination for
 * one link or unlink leg, both in `organization`: an organization id, or
 * `"author"` for the author's own organization.
 */
export async function linkLegFixture(
  name: string,
  organization = "reuse-organization",
) {
  const { author, signingPublicKey } = await createAuthor();
  const organizationId =
    organization === "author" ? author.organizationId : organization;
  const keyPair = generateKemSeedAndKeyPair();
  const fixture = {
    encapsulationPublicKey: keyPair.publicKey,
    organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  };
  const projection = await createContainerWriterProjectionFixture({
    ...fixture,
    containerId: `${name}-root`,
  });
  const sibling = await createContainerWriterProjectionFixture({
    ...fixture,
    containerId: `${name}-sibling`,
    parentProjection: projection,
  });
  const created = await buildMaterializedDocumentCreatePlan({
    author,
    containerProjection: projection,
    documentId: `${name}-document`,
    targetSecretKey: keyPair.secretKey,
    trustedLocalProjection: true,
  });
  const writerProjection = servedWriterProjection(
    createResponse(created.plan),
    [projection],
    [],
  );
  return {
    author,
    keyPair,
    projection,
    resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: keyPair.publicKey,
      signingKeyFingerprint: author.signerKeyFingerprint,
      signingPublicKey,
      userId: author.signerUserId,
    }),
    sibling,
    writerProjection,
  };
}

/** The writer projection served once `leg`'s document links into its sibling. */
export async function linkedWriterProjection(
  leg: Awaited<ReturnType<typeof linkLegFixture>>,
): Promise<DocumentWriterProjectionResponse> {
  const { projection, sibling, writerProjection } = leg;
  const linked = await buildMaterializedDocumentLinkSetMutationPlan({
    prepareBlobRewraps: async () => [],
    author: leg.author,
    operation: "link",
    targetContainerProjection: sibling,
    targetSecretKey: leg.keyPair.secretKey,
    trustedLocalProjection: true,
    writerProjection,
  });
  const linkResponse = await createLinkSetResponseFromRequest(
    writerProjection.documentId,
    linked.plan.request,
    writerProjection.contentKeyBundle,
  );
  return servedWriterProjection(
    linkResponse,
    [projection, sibling],
    [writerProjection.documentManifest],
  );
}

/**
 * The writer projection served once `leg`'s document, linked into its
 * sibling, is unlinked from the root it was created in: a move.
 */
export async function movedWriterProjection(
  leg: Awaited<ReturnType<typeof linkLegFixture>>,
): Promise<DocumentWriterProjectionResponse> {
  const linked = await linkedWriterProjection(leg);
  const unlinked = await buildMaterializedDocumentLinkSetMutationPlan({
    prepareBlobRewraps: async () => [],
    author: leg.author,
    operation: "unlink",
    targetContainerProjection: leg.projection,
    targetSecretKey: leg.keyPair.secretKey,
    trustedLocalProjection: true,
    writerProjection: linked,
  });
  const unlinkResponse = await createLinkSetResponseFromRequest(
    linked.documentId,
    unlinked.plan.request,
    linked.contentKeyBundle,
  );
  return servedWriterProjection(
    unlinkResponse,
    [leg.sibling],
    [linked.documentManifest, ...linked.documentManifestHistory],
  );
}

/** The `linkDocumentResult` failure a mock API answers with. */
export function linkSetRefusal(
  documentId: string,
  failure: DocumentLinkSetMutationFailure,
  onReport: () => void = () => {},
) {
  return {
    ...failure,
    kind: "http" as const,
    method: "POST" as const,
    ok: false as const,
    path: `/documents/${documentId}/link`,
    report: onReport,
    statusText: "Conflict",
  };
}

/** `binding` as listed once its blob carries exactly `targets`. */
export async function bindingWithTargets(
  binding: BlobAttachmentSummary,
  projection: DocumentWriterProjectionResponse,
  targets: BlobAttachmentSummary["contentKeyBundle"]["targets"],
): Promise<BlobAttachmentSummary> {
  const references = targets.map(contentKeyTargetReference);
  const targetHash = await computeBlobContentKeyTargetHash(references);
  const current = {
    ...binding.blobKekTargets,
    documentManifestHashes: [projection.documentManifest.manifestHash],
    linkedContainerManifestHashes: references
      .map((target) => target.containerManifestHash)
      .sort(),
    linkedContainerKeyEpochIds: references
      .map((target) => target.containerKeyEpochId)
      .sort(),
    targets: references.map((target) => ({ ...target })),
    blobKeyTargetHash: targetHash,
  };
  const { targets: _targets, blobAccessManifestHash: _old, ...rest } = current;
  return {
    ...binding,
    blobKekTargets: {
      ...current,
      blobAccessManifestHash: await computeBlobAccessManifestHash({
        version: 1,
        ...rest,
      }),
    },
    contentKeyBundle: { ...binding.contentKeyBundle, targetHash, targets },
  };
}

/** What the device holds locally for a server document. */
export type LocalView =
  | "absent"
  | "empty"
  | "held"
  | "detached"
  | "pending"
  | "metadata";

/** Seed one local view of `documentId`; `absent` holds nothing. */
export async function seedLocalView(
  execSql: ExecSql,
  documentId: string,
  view: LocalView,
): Promise<void> {
  if (view === "absent") return;
  await ensureDocumentsSchema(execSql);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const localId = `${documentId}-local`;
  const now = new Date().toISOString();
  await db
    .insert(documents)
    .values({
      appKind: view === "metadata" ? "container-metadata" : DOCUMENTS_APP_KIND,
      documentId,
      localId,
      updatedAt: now,
    })
    .run();
  const attachment = {
    byteLength: 1,
    contentSha256: "digest",
    localId,
    mimeType: null,
    slotId: "slot",
    storageKey: `${localId}-bytes`,
  };
  if (view === "held" || view === "detached") {
    await db
      .insert(documentAttachmentBlobProjection)
      .values({
        ...attachment,
        blobId: "blob",
        detachedAt: view === "detached" ? now : null,
        updatedAt: now,
      })
      .run();
  }
  if (view === "pending") {
    await db
      .insert(documentPendingAttachments)
      .values({ ...attachment, createdAt: now, name: "file.txt" })
      .run();
  }
}
