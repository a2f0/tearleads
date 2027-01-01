import { z } from "zod";
import {
  documentSyncRequestEnvelopeRefinements,
  documentSyncRequestPullRefinements,
} from "../documentSyncRefinements";
import { classifyDocumentSyncRequestMode } from "../documentSyncRequestMode";
import { isPlainObject } from "../isPlainObject";
import {
  refinedSchema,
  registerJsonSchemaFragment,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedPositiveIntegerSchema,
  boundedStringSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  plainObjectSchema,
  positiveIntegerSchema,
  reportIssue,
  sha256HexStringSchema,
} from "../schema";
import { MAX_INLINE_CONTAINER_REKEYS } from "../util/containerKekKeyringWire";
import {
  DocumentContentKeyKeyringWireRecordSchema,
  DocumentContentKeyPredecessorBridgeWireRecordSchema,
  SignedDocumentContentKeyBundleWireRecordSchema,
} from "../util/documentContentKeyWire";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
  MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
} from "../util/documentSyncLimits";
import { isUuidV4String, UUID_V4_PATTERN } from "../util/uuid";
import { isWalLsnString, WAL_LSN_PATTERN } from "../util/walLsn";
import {
  type ContainerMutationRequest,
  ContainerMutationRequestSchema,
  containerMutationRequestShape,
} from "./container";
import {
  ContainerManifestPathSchema,
  type ContainerManifestRef,
  ContainerManifestRefSchema,
} from "./containerManifestRef";
import {
  ContentKeyWrappedKeySchema,
  contentKeyWrappingMetadataSchema,
} from "./contentKeyEnvelopeSchema";

export {
  ContainerManifestPathSchema,
  type ContainerManifestRef,
  ContainerManifestRefSchema,
};

export const ContainerManifestRefArrayArraySchema = arraySchema(
  ContainerManifestPathSchema,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS,
);

export const DocumentContentKeyTargetEnvelopeSchema = loosePlainObject({
  containerId: nonEmptyStringSchema,
  containerKeyEpoch: positiveIntegerSchema,
  containerKeyEpochId: nonEmptyStringSchema,
  containerManifestHash: nonEmptyStringSchema,
  wrappedKey: ContentKeyWrappedKeySchema,
  wrappingMetadata: contentKeyWrappingMetadataSchema("document"),
});

export type DocumentContentKeyTargetEnvelope = z.infer<
  typeof DocumentContentKeyTargetEnvelopeSchema
>;

export const DocumentContentKeyBundleRequestSchema = loosePlainObject({
  contentKeyCommitment: sha256HexStringSchema,
  contentKeyEpoch: positiveIntegerSchema,
  linkSetManifestHash: nonEmptyStringSchema,
  predecessorBridge:
    DocumentContentKeyPredecessorBridgeWireRecordSchema.nullable().optional(),
  sealedKeyring:
    DocumentContentKeyKeyringWireRecordSchema.nullable().optional(),
  signedBundle: SignedDocumentContentKeyBundleWireRecordSchema.optional(),
  targetHash: nonEmptyStringSchema,
  targets: arraySchema(
    DocumentContentKeyTargetEnvelopeSchema,
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  ),
});

export type DocumentContentKeyBundleRequest = z.infer<
  typeof DocumentContentKeyBundleRequestSchema
>;

// One update's contract wherever a request carries one: no string of it is
// longer than a sync request, and each route holds the whole update to that
// many serialized bytes, so no route accepts an update a response page cannot
// serve.
const outgoingUpdateStringSchema = boundedNonEmptyStringSchema(
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
);

export const DocumentSyncOutgoingUpdateSchema = loosePlainObject({
  dependencyVersionVector: outgoingUpdateStringSchema,
  encryptedData: outgoingUpdateStringSchema,
  id: registerJsonSchemaFragment(z.string().refine(isUuidV4String), {
    pattern: UUID_V4_PATTERN.source,
    type: "string",
  }),
  partialEndVersionVector: outgoingUpdateStringSchema,
  partialStartVersionVector: outgoingUpdateStringSchema,
  plaintextHash: nonEmptyStringSchema,
  writeHeader: plainObjectSchema,
});

export type DocumentOutgoingUpdate = z.infer<
  typeof DocumentSyncOutgoingUpdateSchema
>;

// Document sync published container keyrings as opaque records before the
// canonical container-mutation schema described their fields. Keep that one
// existing OpenAPI view stable while runtime validation delegates to the shared
// schema used by newer operations.
const DocumentSyncContainerMutationRequestSchema = registerJsonSchemaView(
  z.custom<ContainerMutationRequest>(
    (value) => ContainerMutationRequestSchema.safeParse(value).success,
  ),
  z.looseObject({
    ...containerMutationRequestShape,
    keyring: plainObjectSchema.nullable(),
    userRecipientKeys: z.array(plainObjectSchema).optional(),
    wraps: z.array(plainObjectSchema),
  }),
);

export const WalLsnSchema = registerJsonSchemaFragment(
  z.string().refine(isWalLsnString),
  { pattern: WAL_LSN_PATTERN.source, type: "string" },
);

function exceedsCrossFieldScanBounds(
  outgoingUpdateCount: number,
  authorizingContainerPathRefs: unknown,
): boolean {
  if (outgoingUpdateCount > MAX_DOCUMENT_SYNC_OUTGOING_UPDATES) return true;
  return (
    Array.isArray(authorizingContainerPathRefs) &&
    authorizingContainerPathRefs.length > MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS
  );
}

/**
 * A processed cursor needs the non-null version vector it was recorded with.
 */
export function addPullFrontierIssues(
  request: {
    readonly localVersionVector: string | null;
    readonly processedThroughUpdateId?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (
    request.processedThroughUpdateId !== undefined &&
    request.localVersionVector === null
  ) {
    reportIssue(
      context,
      "a processed cursor needs the version vector it was recorded with",
      "processedThroughUpdateId",
    );
  }
}

/** How many updates one page of a document pull may hold. */
export const DocumentPullPageLimitSchema = boundedPositiveIntegerSchema(
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
);

/** The last update a client has already taken from a document's pull. */
export const ProcessedThroughUpdateIdSchema = registerJsonSchemaFragment(
  z.string().refine(isUuidV4String),
  { pattern: UUID_V4_PATTERN.source, type: "string" },
);

export const DocumentSyncRequestSchema = refinedSchema(
  loosePlainObject({
    authorizingContainerPathRefs:
      ContainerManifestRefArrayArraySchema.optional(),
    // Each rotation carries a keyring sized by its epoch, so the batch is
    // bounded here as well as in the runtime guard.
    containerRekeys: arraySchema(
      DocumentSyncContainerMutationRequestSchema,
      MAX_INLINE_CONTAINER_REKEYS,
    ).optional(),
    contentKeyBundle: DocumentContentKeyBundleRequestSchema.optional(),
    contentKeyEpoch: positiveIntegerSchema,
    expectedLinkSetManifestHash: nonEmptyStringSchema,
    expectedTargetHash: nonEmptyStringSchema,
    includeCommittedFrontier: z.boolean().optional(),
    inlineRekeyCommitId: sha256HexStringSchema.optional(),
    localVersionVector: boundedStringSchema(
      MAX_DOCUMENT_SYNC_REQUEST_BYTES,
    ).nullable(),
    maxPageUpdates: DocumentPullPageLimitSchema.optional(),
    minLsn: WalLsnSchema.optional(),
    outgoingUpdates: arraySchema(
      DocumentSyncOutgoingUpdateSchema,
      MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    ),
    processedThroughUpdateId: ProcessedThroughUpdateIdSchema.optional(),
    pullCursor: boundedNonEmptyStringSchema(
      MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
    ).optional(),
    recoveryRepublish: z.boolean().optional(),
    supportsPullPagination: z.literal(true),
  }),
  [
    ...documentSyncRequestEnvelopeRefinements,
    ...documentSyncRequestPullRefinements,
  ],
  (request, context) => {
    if (!Array.isArray(request.outgoingUpdates)) {
      return;
    }
    // The field schemas have already recorded their cardinality errors. Do
    // not let the cross-field checks below rescan attacker-sized arrays after
    // those bounded schemas deliberately stopped before item validation.
    if (
      exceedsCrossFieldScanBounds(
        request.outgoingUpdates.length,
        request.authorizingContainerPathRefs,
      )
    ) {
      return;
    }

    const hasOutgoingUpdates = request.outgoingUpdates.length > 0;
    const hasContainerRekeys = (request.containerRekeys?.length ?? 0) !== 0;
    const carriesWrite =
      hasOutgoingUpdates ||
      hasContainerRekeys ||
      request.contentKeyBundle !== undefined ||
      request.authorizingContainerPathRefs !== undefined ||
      request.recoveryRepublish === true;
    if (hasContainerRekeys !== (request.inlineRekeyCommitId !== undefined)) {
      reportIssue(
        context,
        "inline rekey commit id must accompany container rekeys",
        "inlineRekeyCommitId",
      );
    }
    if (request.pullCursor !== undefined && carriesWrite) {
      reportIssue(context, "continued pulls must be read-only", "pullCursor");
    }
    addPullFrontierIssues(request, context);
    const requestMode = classifyDocumentSyncRequestMode({
      authorizingContainerPathRefsPresent:
        request.authorizingContainerPathRefs !== undefined,
      hasContainerRekeys,
      hasOutgoingUpdates,
    });

    if (requestMode === "invalid-authorizing-path-refs-absent") {
      reportIssue(
        context,
        "authorizing container paths are required for outgoing updates",
        "authorizingContainerPathRefs",
      );
    }

    if (requestMode === "invalid-rekeys-without-write") {
      reportIssue(
        context,
        "container rekeys require an outgoing update",
        "containerRekeys",
      );
    }

    if (
      new Set(
        request.outgoingUpdates
          .filter(isPlainObject)
          .map((update) => Reflect.get(update, "id")),
      ).size !== request.outgoingUpdates.length
    ) {
      reportIssue(
        context,
        "outgoing update ids must be unique",
        "outgoingUpdates",
      );
    }
  },
);

export type DocumentSyncRequest = z.infer<typeof DocumentSyncRequestSchema>;
