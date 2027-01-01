import { z } from "zod";
import {
  documentPullQueryRequestUniqueIdsRefinement,
  documentSyncRequestPullFrontierRefinements,
} from "../documentSyncRefinements";
import { isPlainObject } from "../isPlainObject";
import { refinedSchema } from "../jsonSchema";
import {
  boundedNonEmptyArraySchema,
  boundedNonEmptyStringSchema,
  boundedStringSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  reportIssue,
  schemaGuard,
} from "../schema";
import {
  MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
} from "../util/documentSyncLimits";
import {
  addPullFrontierIssues,
  DocumentPullPageLimitSchema,
  ProcessedThroughUpdateIdSchema,
  WalLsnSchema,
} from "./documentSyncSchema";

export const MAX_DOCUMENT_PULL_BATCH_ITEMS = 32;

const DocumentPullQueryItemViewSchema = z.strictObject({
  contentKeyEpoch: positiveIntegerSchema,
  documentId: nonEmptyStringSchema,
  expectedLinkSetManifestHash: nonEmptyStringSchema,
  expectedTargetHash: nonEmptyStringSchema,
  includeCommittedFrontier: z.boolean().optional(),
  localVersionVector: boundedStringSchema(
    MAX_DOCUMENT_SYNC_REQUEST_BYTES,
  ).nullable(),
  maxPageUpdates: DocumentPullPageLimitSchema.optional(),
  minLsn: WalLsnSchema.optional(),
  processedThroughUpdateId: ProcessedThroughUpdateIdSchema.optional(),
  pullCursor: boundedNonEmptyStringSchema(
    MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  ).optional(),
  supportsPullPagination: z.literal(true),
});

export const DocumentPullQueryItemSchema = refinedSchema(
  DocumentPullQueryItemViewSchema,
  documentSyncRequestPullFrontierRefinements,
  addPullFrontierIssues,
);

export type DocumentPullQueryItem = z.infer<typeof DocumentPullQueryItemSchema>;

/** Refuses a batch whose `field` names one document twice. */
export function refineDistinctDocumentIds<Field extends string>(field: Field) {
  return (
    value: Readonly<Record<Field, unknown>>,
    context: z.RefinementCtx,
  ): void => {
    const entries: unknown = value[field];
    if (!Array.isArray(entries)) return;
    const ids = entries
      .filter(isPlainObject)
      .map((item) => Reflect.get(item, "documentId"))
      .filter((id): id is string => typeof id === "string");
    if (new Set(ids).size !== ids.length) {
      reportIssue(context, `${field} must not repeat a documentId`, field);
    }
  };
}

const QueryDocumentPullsRequestViewSchema = z.strictObject({
  items: boundedNonEmptyArraySchema(
    DocumentPullQueryItemSchema,
    MAX_DOCUMENT_PULL_BATCH_ITEMS,
  ),
});

export const QueryDocumentPullsRequestSchema = refinedSchema(
  QueryDocumentPullsRequestViewSchema,
  [documentPullQueryRequestUniqueIdsRefinement],
  refineDistinctDocumentIds("items"),
);

export type QueryDocumentPullsRequest = z.infer<
  typeof QueryDocumentPullsRequestSchema
>;

export const isQueryDocumentPullsRequest = schemaGuard(
  QueryDocumentPullsRequestSchema,
);
