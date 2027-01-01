import { z } from "zod";
import {
  documentDekLogSingleKeyringRefinement,
  documentSyncResponseCommitLsnModeRefinement,
  documentSyncResponseCommitLsnSentinelRefinement,
  documentSyncResponseHistoricalBundlesRefinement,
  documentSyncResponsePullPageCountRefinement,
  documentSyncResponsePullPageRefinement,
} from "../../documentSyncRefinements";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
} from "../../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyArraySchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  plainObjectSchema,
  plainRecordSchema,
  positiveIntegerSchema,
  sha256HexStringSchema,
  whenWellFormed,
} from "../../schema";
import {
  DOCUMENT_DEK_LOG_PAGE_LIMIT,
  DocumentContentKeyKeyringWireRecordSchema,
  DocumentContentKeyPredecessorBridgeWireRecordSchema,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  SignedDocumentContentKeyBundleWireRecordSchema,
} from "../../util/documentContentKeyWire";
import {
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
  MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
} from "../../util/documentSyncLimits";
import { isUuidV4String, UUID_V4_PATTERN } from "../../util/uuid";
import { TransparencyProofEnvelopeSchema } from "../transparencyProofEnvelope";

export const DocumentContentKeyTargetEnvelopeResponseSchema = loosePlainObject({
  containerId: nonEmptyStringSchema,
  containerKeyEpoch: positiveIntegerSchema,
  containerKeyEpochId: nonEmptyStringSchema,
  containerManifestHash: nonEmptyStringSchema,
  wrappedKey: nonEmptyStringSchema,
  wrappingMetadata: plainObjectSchema,
});

export type DocumentContentKeyTargetEnvelopeResponse = z.infer<
  typeof DocumentContentKeyTargetEnvelopeResponseSchema
>;

const DocumentContentKeyTargetResponseSchema = loosePlainObject({
  containerId: nonEmptyStringSchema,
  containerKeyEpoch: positiveIntegerSchema,
  containerKeyEpochId: nonEmptyStringSchema,
  containerManifestHash: nonEmptyStringSchema,
});

export const DocumentKekTargetsResponseSchema = loosePlainObject({
  documentId: z.string(),
  documentKeyTargetHash: nonEmptyStringSchema,
  linkedContainerKeyEpochIds: nonEmptyArraySchema(nonEmptyStringSchema),
  linkedContainerManifestHashes: nonEmptyArraySchema(nonEmptyStringSchema),
  linkSetManifestHash: nonEmptyStringSchema,
  targets: nonEmptyArraySchema(plainObjectSchema),
});

export type DocumentKekTargetsResponse = z.infer<
  typeof DocumentKekTargetsResponseSchema
>;

export const DocumentContentKeyBundleResponseSchema = loosePlainObject({
  contentKeyCommitment: sha256HexStringSchema,
  contentKeyEpoch: positiveIntegerSchema,
  documentId: z.string(),
  linkSetManifestHash: nonEmptyStringSchema,
  predecessorBridge:
    DocumentContentKeyPredecessorBridgeWireRecordSchema.nullable(),
  previousBundleHash: sha256HexStringSchema.nullable().optional(),
  sealedKeyring: DocumentContentKeyKeyringWireRecordSchema.nullable(),
  signedBundle: SignedDocumentContentKeyBundleWireRecordSchema,
  targetHash: nonEmptyStringSchema,
  targets: nonEmptyArraySchema(DocumentContentKeyTargetEnvelopeResponseSchema),
});

export type DocumentContentKeyBundleResponse = z.infer<
  typeof DocumentContentKeyBundleResponseSchema
>;

export const DocumentDekLogEpochResponseSchema = loosePlainObject({
  contentKeyCommitment: sha256HexStringSchema,
  contentKeyEpoch: boundedPositiveIntegerSchema(MAX_DOCUMENT_CONTENT_KEY_EPOCH),
  linkSetManifestHash: nonEmptyStringSchema,
  predecessorBridge:
    DocumentContentKeyPredecessorBridgeWireRecordSchema.nullable(),
  sealedKeyring: DocumentContentKeyKeyringWireRecordSchema.nullable(),
  signedBundle: SignedDocumentContentKeyBundleWireRecordSchema,
  targetHash: nonEmptyStringSchema,
  targets: arraySchema(
    DocumentContentKeyTargetEnvelopeResponseSchema,
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  ),
});

export type DocumentDekLogEpochResponse = z.infer<
  typeof DocumentDekLogEpochResponseSchema
>;

export const DocumentDekLogResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    loosePlainObject({
      documentId: nonEmptyStringSchema,
      epochs: arraySchema(
        DocumentDekLogEpochResponseSchema,
        DOCUMENT_DEK_LOG_PAGE_LIMIT,
      ),
      hasMore: z.boolean(),
      transparencyProof: TransparencyProofEnvelopeSchema.optional(),
    }).superRefine(({ epochs }, context) => {
      if (epochs.filter((epoch) => epoch.sealedKeyring !== null).length > 1) {
        context.addIssue({
          code: "custom",
          message: "document DEK log pages contain at most one keyring",
          path: ["epochs"],
        });
      }
    }, whenWellFormed),
    [documentDekLogSingleKeyringRefinement],
  );

export type DocumentDekLogResponse = z.infer<
  typeof DocumentDekLogResponseSchema
>;

export function isDocumentDekLogResponse(
  value: unknown,
): value is DocumentDekLogResponse {
  return DocumentDekLogResponseSchema.safeParse(value).success;
}

export const DocumentContentHeadResponseSchema = loosePlainObject({
  committedVersionVectorHash: sha256HexStringSchema,
  prevHash: sha256HexStringSchema.nullable(),
  sequence: positiveIntegerSchema,
});

export type DocumentContentHeadResponse = z.infer<
  typeof DocumentContentHeadResponseSchema
>;

export const DocumentSyncUpdateResponseSchema = loosePlainObject({
  accessEpoch: positiveIntegerSchema,
  authorizationTargets: nonEmptyArraySchema(
    DocumentContentKeyTargetResponseSchema,
  ).optional(),
  authorFingerprint: z.string(),
  contentHead: DocumentContentHeadResponseSchema.optional(),
  createdAt: z.string(),
  dependencyVersionVector: z.string(),
  documentId: z.string(),
  encryptedData: z.string(),
  id: z.string(),
  partialEndVersionVector: z.string(),
  partialStartVersionVector: z.string(),
  plaintextHash: nonEmptyStringSchema,
  writeHeader: plainObjectSchema,
});

export type DocumentSyncUpdateResponse = z.infer<
  typeof DocumentSyncUpdateResponseSchema
>;

export const DocumentSyncPullPageResponseSchema = loosePlainObject({
  committedVersionVector: nonEmptyStringSchema.optional(),
  hasMore: z.boolean(),
  nextCursor: boundedNonEmptyStringSchema(
    MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  ).nullable(),
  processedCursorMissing: z.boolean().optional(),
  throughUpdateCount: nonNegativeIntegerSchema,
  throughUpdateId: registerJsonSchemaFragment(
    z.string().refine(isUuidV4String),
    { pattern: UUID_V4_PATTERN.source, type: "string" },
  ).nullable(),
});

export type DocumentSyncPullPageResponse = z.infer<
  typeof DocumentSyncPullPageResponseSchema
>;

function contentKeyEpochOf(bundle: unknown): number | null {
  if (typeof bundle !== "object" || bundle === null) return null;
  const contentKeyEpoch: unknown = Reflect.get(bundle, "contentKeyEpoch");
  return typeof contentKeyEpoch === "number" ? contentKeyEpoch : null;
}

/**
 * The client already holds the current epoch's bundle, so the array holds the
 * distinct older epochs that served updates cite; the client rejects any epoch
 * not older than the one it planned against. Field issues do not stop this
 * object refinement, so it judges only epochs that parsed.
 */
function addHistoricalContentKeyBundleIssues(
  response: { readonly contentKeyBundles: unknown },
  context: z.RefinementCtx,
): void {
  if (!Array.isArray(response.contentKeyBundles)) return;
  const seenEpochs = new Set<number>();
  // forEach skips holes exactly as arraySchema's item validation does.
  response.contentKeyBundles.forEach((bundle: unknown, index: number) => {
    const contentKeyEpoch = contentKeyEpochOf(bundle);
    if (contentKeyEpoch === null) return;
    if (seenEpochs.has(contentKeyEpoch)) {
      context.addIssue({
        code: "custom",
        message: "content-key bundles must be distinct epochs",
        path: ["contentKeyBundles", index, "contentKeyEpoch"],
      });
    }
    seenEpochs.add(contentKeyEpoch);
  });
}

export const commitLsnResponseShape = {
  commitLsn: z.string().nullable(),
  commitLsnMode: z.union([z.literal("tracked"), z.literal("untracked")]),
};

/** The 0/0 sentinel and the untracked mode imply each other. */
export function addCommitLsnIssues(
  response: {
    readonly commitLsn: string | null;
    readonly commitLsnMode: "tracked" | "untracked";
  },
  context: z.RefinementCtx,
): void {
  if (response.commitLsnMode === "untracked" && response.commitLsn !== "0/0") {
    context.addIssue({
      code: "custom",
      message: "untracked commit LSN must use the 0/0 sentinel",
      path: ["commitLsn"],
    });
  }
  if (response.commitLsn === "0/0" && response.commitLsnMode !== "untracked") {
    context.addIssue({
      code: "custom",
      message: "0/0 commit LSN must be declared untracked",
      path: ["commitLsnMode"],
    });
  }
}

export const DocumentSyncResponseSchema = registerJsonSchemaRuntimeRefinements(
  loosePlainObject({
    acceptedOutgoingContentHeads: plainRecordSchema(
      DocumentContentHeadResponseSchema,
      {
        maxProperties: MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
        nonEmptyKeys: true,
      },
    ).optional(),
    acceptedOutgoingUpdateCreatedAt: plainRecordSchema(nonEmptyStringSchema, {
      maxProperties: MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
      nonEmptyKeys: true,
    }).optional(),
    acceptedOutgoingUpdateIds: arraySchema(
      z.string(),
      MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    ),
    ...commitLsnResponseShape,
    contentKeyBundles: arraySchema(DocumentContentKeyBundleResponseSchema),
    documentId: z.string(),
    pullPage: DocumentSyncPullPageResponseSchema,
    transparencyProof: TransparencyProofEnvelopeSchema.optional(),
    updates: arraySchema(
      DocumentSyncUpdateResponseSchema,
      MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
    ),
  }).superRefine((response, context) => {
    if (
      response.pullPage !== undefined &&
      response.pullPage.hasMore !== (response.pullPage.nextCursor !== null)
    ) {
      context.addIssue({
        code: "custom",
        message: "pull page continuation does not match hasMore",
        path: ["pullPage", "nextCursor"],
      });
    }
    if (
      response.pullPage !== undefined &&
      (response.pullPage.throughUpdateId === null) !==
        (response.pullPage.throughUpdateCount === 0)
    ) {
      context.addIssue({
        code: "custom",
        message: "pull page update count does not match its upper bound",
        path: ["pullPage", "throughUpdateCount"],
      });
    }
    addCommitLsnIssues(response, context);
    addHistoricalContentKeyBundleIssues(response, context);
  }),
  [
    documentSyncResponseCommitLsnModeRefinement,
    documentSyncResponseCommitLsnSentinelRefinement,
    documentSyncResponsePullPageRefinement,
    documentSyncResponsePullPageCountRefinement,
    documentSyncResponseHistoricalBundlesRefinement,
  ],
);

export type DocumentSyncResponse = z.infer<typeof DocumentSyncResponseSchema>;
