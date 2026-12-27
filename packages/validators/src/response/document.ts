import { z } from "zod";
import { documentAttributionCounterRangeRefinement } from "../documentAttributionRefinements";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  safeNonNegativeIntegerSchema,
} from "../schema";
import { EffectiveAccessLevelSchema } from "./accessLevel";
import { ReferencedPrincipalStateResponseSchema } from "./principalReference";
import { SyncWatermarkSchema } from "./syncWatermark";

export const ContainerDocumentSummaryResponseSchema = loosePlainObject({
  createdAt: z.string(),
  currentAccessEpoch: z.number(),
  currentAccessStateHash: nonEmptyStringSchema,
  effectiveAccessLevel: EffectiveAccessLevelSchema,
  hasMissingBlobBytes: z.boolean().optional(),
  id: z.string(),
  linkedContainerIds: arraySchema(z.string()),
  referencedPrincipals: arraySchema(ReferencedPrincipalStateResponseSchema),
  updateCount: nonNegativeIntegerSchema,
  updatedAt: z.string(),
});

export type ContainerDocumentSummary = z.infer<
  typeof ContainerDocumentSummaryResponseSchema
>;

/**
 * One document's head on a `headsOnly` lane's page: what tells a client
 * whether the record it holds is behind. Loose, like every response row
 * here, so a field added to a head later does not fail the clients already
 * published. What keeps a page of full summaries from answering a heads lane
 * is the API client's check of each lane's page against its request.
 */
export const ContainerDocumentHeadResponseSchema = loosePlainObject({
  currentAccessEpoch: z.number(),
  currentAccessStateHash: nonEmptyStringSchema,
  hasMissingBlobBytes: z.boolean().optional(),
  id: z.string(),
  updateCount: nonNegativeIntegerSchema,
});

export type ContainerDocumentHead = z.infer<
  typeof ContainerDocumentHeadResponseSchema
>;

export const ContainerDocumentSyncTombstoneResponseSchema = loosePlainObject({
  containerId: z.string(),
  documentId: z.string(),
  updatedAt: z.string(),
});

export type ContainerDocumentSyncTombstone = z.infer<
  typeof ContainerDocumentSyncTombstoneResponseSchema
>;

export const ListContainerDocumentsResponseSchema = loosePlainObject({
  hasMore: z.boolean(),
  /**
   * The page's documents as heads. Present exactly when the lane asked for
   * `headsOnly`, and `items` is then empty: the rows, their order, the
   * cursor, and the tombstones are those of the full page.
   */
  heads: arraySchema(ContainerDocumentHeadResponseSchema).optional(),
  items: arraySchema(ContainerDocumentSummaryResponseSchema),
  nextWatermark: SyncWatermarkSchema.nullable(),
  tombstones: arraySchema(ContainerDocumentSyncTombstoneResponseSchema),
});

export type ListContainerDocumentsResponse = z.infer<
  typeof ListContainerDocumentsResponseSchema
>;

const DocumentEditAttributionSegmentShape = {
  authorityKind: z.literal("direct"),
  endCounter: safeNonNegativeIntegerSchema,
  peerId: nonEmptyStringSchema,
  startCounter: safeNonNegativeIntegerSchema,
  writerKeyFingerprint: nonEmptyStringSchema,
  writerUserId: nonEmptyStringSchema,
} as const;

const DocumentEditAttributionSegmentResponseViewSchema = z.looseObject(
  DocumentEditAttributionSegmentShape,
);

export const DocumentEditAttributionSegmentResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      loosePlainObject(DocumentEditAttributionSegmentShape).refine(
        (segment) => segment.startCounter < segment.endCounter,
        { message: "Attribution segment start must precede its end" },
      ),
      DocumentEditAttributionSegmentResponseViewSchema,
    ),
    [documentAttributionCounterRangeRefinement],
  );

export type DocumentEditAttributionSegmentResponse = z.infer<
  typeof DocumentEditAttributionSegmentResponseSchema
>;

const attributionTimestampSchema = registerJsonSchemaFragment(
  z.iso.datetime(),
  { format: "date-time", type: "string" },
);

const DocumentEditAttributionRangeShape = {
  ...DocumentEditAttributionSegmentShape,
  /**
   * When the server stored the upload that first delivered the range. The
   * server's own clock: every operation in the range existed by then.
   */
  createdAt: attributionTimestampSchema,
  /**
   * The time that upload's writer signed into its write header. The writer's
   * own clock, authenticated but self-reported.
   */
  signedAt: attributionTimestampSchema,
  updateId: nonEmptyStringSchema,
} as const;

const DocumentEditAttributionRangeResponseViewSchema = z.looseObject(
  DocumentEditAttributionRangeShape,
);

export const DocumentEditAttributionRangeResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      loosePlainObject(DocumentEditAttributionRangeShape).refine(
        (range) => range.startCounter < range.endCounter,
        { message: "Attribution range start must precede its end" },
      ),
      DocumentEditAttributionRangeResponseViewSchema,
    ),
    [documentAttributionCounterRangeRefinement],
  );

export type DocumentEditAttributionRangeResponse = z.infer<
  typeof DocumentEditAttributionRangeResponseSchema
>;

export const DocumentEditAttributionResponseSchema = loosePlainObject({
  attributionRevision: safeNonNegativeIntegerSchema,
  documentId: nonEmptyStringSchema,
  segments: arraySchema(DocumentEditAttributionSegmentResponseSchema),
  /** True when the compact interval list hit the API response safety limit. */
  truncated: z.boolean().optional(),
});

export type DocumentEditAttributionResponse = z.infer<
  typeof DocumentEditAttributionResponseSchema
>;

const DocumentEditAttributionRangesPageShape = {
  attributionRevision: safeNonNegativeIntegerSchema,
  documentId: nonEmptyStringSchema,
  items: arraySchema(DocumentEditAttributionRangeResponseSchema, 500),
} as const;

const ListDocumentEditAttributionRangesResponseViewSchema = z.union([
  loosePlainObject({
    ...DocumentEditAttributionRangesPageShape,
    hasMore: z.literal(true),
    nextCursor: nonEmptyStringSchema,
  }),
  loosePlainObject({
    ...DocumentEditAttributionRangesPageShape,
    hasMore: z.literal(false),
    nextCursor: z.null(),
  }),
]);

export const ListDocumentEditAttributionRangesResponseSchema =
  registerJsonSchemaView(
    loosePlainObject({
      ...DocumentEditAttributionRangesPageShape,
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }).superRefine((page, context) => {
      const cursorMatchesPage = page.hasMore
        ? page.nextCursor !== null && page.nextCursor.length > 0
        : page.nextCursor === null;
      if (!cursorMatchesPage) {
        context.addIssue({
          code: "custom",
          message: "Attribution range cursor must match the page state",
          path: ["nextCursor"],
        });
      }
    }),
    ListDocumentEditAttributionRangesResponseViewSchema,
  );

export type ListDocumentEditAttributionRangesResponse = z.infer<
  typeof ListDocumentEditAttributionRangesResponseSchema
>;

export function isDocumentEditAttributionResponse(
  value: unknown,
): value is DocumentEditAttributionResponse {
  return DocumentEditAttributionResponseSchema.safeParse(value).success;
}

export function isListDocumentEditAttributionRangesResponse(
  value: unknown,
): value is ListDocumentEditAttributionRangesResponse {
  return ListDocumentEditAttributionRangesResponseSchema.safeParse(value)
    .success;
}

export function isListContainerDocumentsResponse(
  value: unknown,
): value is ListContainerDocumentsResponse {
  return ListContainerDocumentsResponseSchema.safeParse(value).success;
}
