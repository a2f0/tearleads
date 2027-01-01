import type { z } from "zod";
import { documentCreateSeedRefinement } from "../documentCreateSeedRefinements";
import { documentLinkSetPathRefinement } from "../documentSyncRefinements";
import { refinedSchema } from "../jsonSchema";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  plainObjectSchema,
  reportIssue,
  requiredUnknownSchema,
  schemaGuard,
} from "../schema";
import {
  MAX_CONTAINER_PATH_LENGTH,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS,
  MAX_INLINE_CONTAINER_REKEYS,
} from "../util";
import { ContainerMutationRequestSchema } from "./container";
import {
  DocumentCreateSeedRequestSchema,
  refineDocumentSeed,
} from "./documentCreateSeed";
import {
  ContainerManifestPathSchema,
  type ContainerManifestRef,
  ContainerManifestRefArrayArraySchema,
  type DocumentContentKeyBundleRequest,
  DocumentContentKeyBundleRequestSchema,
  type DocumentSyncRequest,
  DocumentSyncRequestSchema,
} from "./documentSyncSchema";

export {
  type ContainerManifestRef,
  ContainerManifestRefArrayArraySchema,
  ContainerManifestRefSchema,
  type DocumentContentKeyBundleRequest,
  DocumentContentKeyBundleRequestSchema,
  type DocumentContentKeyTargetEnvelope,
  DocumentContentKeyTargetEnvelopeSchema,
  type DocumentOutgoingUpdate,
  DocumentSyncOutgoingUpdateSchema,
  type DocumentSyncRequest,
  DocumentSyncRequestSchema,
} from "./documentSyncSchema";

export const documentCreateRequestShape = {
  authorizingContainerPathRefs: ContainerManifestRefArrayArraySchema.optional(),
  body: requiredUnknownSchema,
  containerRekeys: arraySchema(
    ContainerMutationRequestSchema,
    MAX_INLINE_CONTAINER_REKEYS,
  ).optional(),
  contentKeyBundle: DocumentContentKeyBundleRequestSchema,
  event: plainObjectSchema,
  // The API derives the initial link-set manifest from the signed event and
  // the target path; the request commits to it by hash.
  expectedManifestHash: nonEmptyStringSchema,
  targetContainerPathRefs: ContainerManifestPathSchema.optional(),
} satisfies z.ZodRawShape;

/** A document create with no seed: a container's metadata document. */
export const DocumentCreateBaseRequestSchema = loosePlainObject(
  documentCreateRequestShape,
);

/**
 * `POST /documents`. The optional seed is the create's first queued update,
 * committed in the create transaction under the same checks as a standalone
 * sync, so a new document needs no follow-up sync round trip.
 */
export const DocumentCreateRequestSchema = refinedSchema(
  loosePlainObject({
    ...documentCreateRequestShape,
    initialSync: DocumentCreateSeedRequestSchema.optional(),
  }),
  [documentCreateSeedRefinement],
  (value, context) => {
    refineDocumentSeed(value, value.initialSync, context, {
      carrier: "document create",
      path: "initialSync",
    });
  },
);

export type DocumentCreateRequest = z.infer<typeof DocumentCreateRequestSchema>;

// The prior link-set manifest is the document's current head. The server
// resolves it from its own store, while the signed event's previous manifest
// hash pins freshness, so the writer does not echo the bundle back.
export const DocumentLinkSetMutationRequestSchema = refinedSchema(
  loosePlainObject({
    ...documentCreateRequestShape,
    authorizingContainerPathRefs: ContainerManifestRefArrayArraySchema,
    // A container path (root→leaf chain) must carry at least one manifest
    // reference; an empty path authorizes nothing and is never legitimately built.
    targetContainerPathRefs: ContainerManifestPathSchema,
  }),
  [documentLinkSetPathRefinement],
  (request, context) => {
    if (
      !Array.isArray(request.authorizingContainerPathRefs) ||
      !Array.isArray(request.targetContainerPathRefs)
    ) {
      return;
    }
    // The nested schemas have already reported their shape/cardinality
    // errors. Keep this aggregate refinement bounded and never dereference a
    // malformed path after those continuable issues have been replayed.
    if (
      request.authorizingContainerPathRefs.length >
        MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS ||
      request.targetContainerPathRefs.length > MAX_CONTAINER_PATH_LENGTH ||
      request.authorizingContainerPathRefs.some(
        (path) =>
          !Array.isArray(path) || path.length > MAX_CONTAINER_PATH_LENGTH,
      )
    ) {
      return;
    }
    const totalReferences = request.authorizingContainerPathRefs.reduce(
      (total, path) => total + path.length,
      request.targetContainerPathRefs.length,
    );
    if (totalReferences > MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS) {
      reportIssue(
        context,
        documentLinkSetPathRefinement.description,
        "authorizingContainerPathRefs",
      );
    }
  },
);

export type DocumentLinkSetMutationRequest = z.infer<
  typeof DocumentLinkSetMutationRequestSchema
>;

export const DocumentPurgeRequestSchema = loosePlainObject({
  authorizingContainerPathRefs: ContainerManifestPathSchema,
  body: requiredUnknownSchema,
  event: plainObjectSchema,
});

export type DocumentPurgeRequest = z.infer<typeof DocumentPurgeRequestSchema>;

export function isContainerManifestRefArrayArray(
  value: unknown,
): value is ContainerManifestRef[][] {
  return ContainerManifestRefArrayArraySchema.safeParse(value).success;
}

export function isDocumentContentKeyBundleRequest(
  value: unknown,
): value is DocumentContentKeyBundleRequest {
  return DocumentContentKeyBundleRequestSchema.safeParse(value).success;
}

export const isDocumentCreateRequest = schemaGuard(DocumentCreateRequestSchema);

export const isDocumentLinkSetMutationRequest = schemaGuard(
  DocumentLinkSetMutationRequestSchema,
);

export const isDocumentPurgeRequest = schemaGuard(DocumentPurgeRequestSchema);

export function isDocumentSyncRequest(
  value: unknown,
): value is DocumentSyncRequest {
  return DocumentSyncRequestSchema.safeParse(value).success;
}
