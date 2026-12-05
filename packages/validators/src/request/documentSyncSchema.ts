import { z } from "zod";
import {
  classifyDocumentBaselineSegmentFields,
  DOCUMENT_BASELINE_SEGMENT_FIELD_SET_ISSUE_MESSAGE,
} from "../documentBaselineSegment";
import {
  documentSyncRequestEnvelopeRefinements,
  documentSyncRequestPullRefinements,
  documentSyncRequestRotationRefinement,
} from "../documentSyncRefinements";
import { classifyDocumentSyncRequestMode } from "../documentSyncRequestMode";
import { isPlainObject } from "../isPlainObject";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedNonNegativeIntegerSchema,
  boundedPositiveIntegerSchema,
  boundedStringSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  plainObjectSchema,
  positiveIntegerSchema,
  requiredUnknownSchema,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "../schema";
import { MAX_INLINE_CONTAINER_REKEYS } from "../util/containerKekKeyringWire";
import {
  DocumentContentKeyKeyringWireRecordSchema,
  DocumentContentKeyPredecessorBridgeWireRecordSchema,
  SignedDocumentContentKeyBundleWireRecordSchema,
} from "../util/documentContentKeyWire";
import {
  MAX_DOCUMENT_STAGED_BASELINE_SEGMENTS,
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
} from "./container";
import {
  ContainerKekParentRefSchema,
  ContainerManifestPathSchema,
  type ContainerManifestRef,
  ContainerManifestRefListSchema,
  ContainerManifestRefSchema,
  OptionalContainerManifestPathSchema,
} from "./containerManifestRef";
import {
  ContentKeyWrappedKeySchema,
  contentKeyWrappingMetadataSchema,
} from "./contentKeyEnvelopeSchema";
import { PrincipalPolicyRefListSchema } from "./principalPolicyRef";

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

// One update's contract wherever a request carries one: among a sync's
// outgoing updates, as a staged baseline segment, and as a segment of the
// rotation baseline an unlink sends inline. No string of it is longer than a
// sync request, and each of those places holds the whole update to that
// many serialized bytes, so no route accepts an update a response page
// cannot serve.
const outgoingUpdateStringSchema = boundedNonEmptyStringSchema(
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
);

export const DocumentSyncOutgoingUpdateSchema =
  registerJsonSchemaRuntimeRefinements(
    loosePlainObject({
      baselineId: uuidV4StringSchema.optional(),
      // A staged baseline's final segment is sent inline with an index and
      // count past what one request's group holds, so the field bounds are
      // the staged ones; how many segments a request carries is bounded
      // where its array is declared.
      baselineSegmentCount: boundedPositiveIntegerSchema(
        MAX_DOCUMENT_STAGED_BASELINE_SEGMENTS,
      ).optional(),
      baselineSegmentIndex: boundedNonNegativeIntegerSchema(
        MAX_DOCUMENT_STAGED_BASELINE_SEGMENTS - 1,
      ).optional(),
      baselineSegmentsDigest: sha256HexStringSchema.optional(),
      coversThroughUpdateId: registerJsonSchemaFragment(
        z.string().refine(isUuidV4String),
        { pattern: UUID_V4_PATTERN.source, type: "string" },
      ).optional(),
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
    }).superRefine((update, context) => {
      if (classifyDocumentBaselineSegmentFields(update) === "invalid") {
        context.addIssue({
          code: "custom",
          message: DOCUMENT_BASELINE_SEGMENT_FIELD_SET_ISSUE_MESSAGE,
        });
      }
    }),
    [documentSyncRequestRotationRefinement],
  );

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
    body: requiredUnknownSchema,
    containerManifestHistoryRefs: ContainerManifestRefListSchema.optional(),
    destinationParentContainerPathRefs:
      OptionalContainerManifestPathSchema.optional(),
    event: plainObjectSchema,
    expectedManifestHash: nonEmptyStringSchema,
    keyEpoch: plainObjectSchema,
    keyring: plainObjectSchema.nullable(),
    parentContainerPathRefs: OptionalContainerManifestPathSchema.optional(),
    parentKekRef: ContainerKekParentRefSchema.nullable().optional(),
    predecessorBridge: plainObjectSchema.nullable(),
    previousContainerPathRefs: OptionalContainerManifestPathSchema.optional(),
    previousManifestRef: ContainerManifestRefSchema.nullable().optional(),
    principalPolicyRefs: PrincipalPolicyRefListSchema,
    userRecipientKeys: z.array(plainObjectSchema).optional(),
    wraps: z.array(plainObjectSchema),
  }),
);

const WalLsnSchema = registerJsonSchemaFragment(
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
 * A raw-history pull starts from a null version vector, and a processed
 * cursor needs the non-null one it was recorded with.
 */
export function addPullFrontierIssues(
  request: {
    readonly historyMode?: "raw" | undefined;
    readonly localVersionVector: string | null;
    readonly processedThroughUpdateId?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (
    request.processedThroughUpdateId !== undefined &&
    request.localVersionVector === null
  ) {
    context.addIssue({
      code: "custom",
      message:
        "a processed cursor needs the version vector it was recorded with",
      path: ["processedThroughUpdateId"],
    });
  }
  if (request.historyMode === "raw" && request.localVersionVector !== null) {
    context.addIssue({
      code: "custom",
      message: "raw-history pulls must start from a null version vector",
      path: ["localVersionVector"],
    });
  }
}

export const DocumentSyncRequestSchema = registerJsonSchemaRuntimeRefinements(
  loosePlainObject({
    authorizingContainerPathRefs:
      ContainerManifestRefArrayArraySchema.optional(),
    baselineStageId: uuidV4StringSchema.optional(),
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
    historyMode: z
      .literal("raw")
      .describe(
        "Explicit read-only recovery mode that bypasses rotation-baseline redirection and returns retained missing history",
      )
      .optional(),
    inlineRekeyCommitId: sha256HexStringSchema.optional(),
    localVersionVector: boundedStringSchema(
      MAX_DOCUMENT_SYNC_REQUEST_BYTES,
    ).nullable(),
    maxPageUpdates: registerJsonSchemaFragment(
      z.custom<number>(
        (value) =>
          typeof value === "number" &&
          Number.isInteger(value) &&
          value >= 1 &&
          value <= MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
      ),
      {
        maximum: MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
        minimum: 1,
        type: "integer",
      },
    ).optional(),
    minLsn: WalLsnSchema.optional(),
    outgoingUpdates: arraySchema(
      DocumentSyncOutgoingUpdateSchema,
      MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    ),
    processedThroughUpdateId: registerJsonSchemaFragment(
      z.string().refine(isUuidV4String),
      { pattern: UUID_V4_PATTERN.source, type: "string" },
    ).optional(),
    pullCursor: boundedNonEmptyStringSchema(
      MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
    ).optional(),
    supportsPullPagination: z.literal(true),
  }).superRefine((request, context) => {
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
    const hasContainerRekeys = (request.containerRekeys?.length ?? 0) > 0;
    const carriesWrite =
      hasOutgoingUpdates ||
      hasContainerRekeys ||
      request.contentKeyBundle !== undefined ||
      request.authorizingContainerPathRefs !== undefined;
    if (hasContainerRekeys !== (request.inlineRekeyCommitId !== undefined)) {
      context.addIssue({
        code: "custom",
        message: "inline rekey commit id must accompany container rekeys",
        path: ["inlineRekeyCommitId"],
      });
    }
    if (request.pullCursor !== undefined && carriesWrite) {
      context.addIssue({
        code: "custom",
        message: "continued pulls must be read-only",
        path: ["pullCursor"],
      });
    }
    if (request.historyMode === "raw" && carriesWrite) {
      context.addIssue({
        code: "custom",
        message: "raw-history pulls must be read-only",
        path: ["historyMode"],
      });
    }
    addPullFrontierIssues(request, context);
    const requestMode = classifyDocumentSyncRequestMode({
      authorizingContainerPathRefsPresent:
        request.authorizingContainerPathRefs !== undefined,
      hasContainerRekeys,
      hasOutgoingUpdates,
    });

    if (requestMode === "invalid-authorizing-path-refs-absent") {
      context.addIssue({
        code: "custom",
        message:
          "authorizing container paths are required for outgoing updates",
        path: ["authorizingContainerPathRefs"],
      });
    }

    if (requestMode === "invalid-rekeys-without-write") {
      context.addIssue({
        code: "custom",
        message: "container rekeys require an outgoing update",
        path: ["containerRekeys"],
      });
    }

    if (
      new Set(
        request.outgoingUpdates
          .filter(isPlainObject)
          .map((update) => Reflect.get(update, "id")),
      ).size !== request.outgoingUpdates.length
    ) {
      context.addIssue({
        code: "custom",
        message: "outgoing update ids must be unique",
        path: ["outgoingUpdates"],
      });
    }
  }),
  [
    ...documentSyncRequestEnvelopeRefinements,
    ...documentSyncRequestPullRefinements,
  ],
);

export type DocumentSyncRequest = z.infer<typeof DocumentSyncRequestSchema>;
