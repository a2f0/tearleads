import { z } from "zod";
import {
  documentPullQueryRequestUniqueIdsRefinement,
  documentSyncRequestPullFrontierRefinements,
} from "../documentSyncRefinements";
import { isPlainObject } from "../isPlainObject";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  boundedNonEmptyArraySchema,
  boundedNonEmptyStringSchema,
  boundedStringSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
} from "../schema";
import {
  MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
} from "../util/documentSyncLimits";
import { isUuidV4String, UUID_V4_PATTERN } from "../util/uuid";
import { isWalLsnString, WAL_LSN_PATTERN } from "../util/walLsn";

export const MAX_DOCUMENT_PULL_BATCH_ITEMS = 32;

const PullWalLsnSchema = registerJsonSchemaFragment(
  z.string().refine(isWalLsnString),
  { pattern: WAL_LSN_PATTERN.source, type: "string" },
);

const DocumentPullQueryItemViewSchema = z.strictObject({
  contentKeyEpoch: positiveIntegerSchema,
  documentId: nonEmptyStringSchema,
  expectedLinkSetManifestHash: nonEmptyStringSchema,
  expectedTargetHash: nonEmptyStringSchema,
  historyMode: z.literal("raw").optional(),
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
  minLsn: PullWalLsnSchema.optional(),
  processedThroughUpdateId: registerJsonSchemaFragment(
    z.string().refine(isUuidV4String),
    { pattern: UUID_V4_PATTERN.source, type: "string" },
  ).optional(),
  pullCursor: boundedNonEmptyStringSchema(
    MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  ).optional(),
  supportsPullPagination: z.literal(true),
});

export const DocumentPullQueryItemSchema = registerJsonSchemaRuntimeRefinements(
  registerJsonSchemaView(
    DocumentPullQueryItemViewSchema.superRefine((request, context) => {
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
      if (
        request.historyMode === "raw" &&
        request.localVersionVector !== null
      ) {
        context.addIssue({
          code: "custom",
          message: "raw-history pulls must start from a null version vector",
          path: ["localVersionVector"],
        });
      }
    }),
    DocumentPullQueryItemViewSchema,
  ),
  documentSyncRequestPullFrontierRefinements,
);

export type DocumentPullQueryItem = z.infer<typeof DocumentPullQueryItemSchema>;

const QueryDocumentPullsRequestViewSchema = z.strictObject({
  items: boundedNonEmptyArraySchema(
    DocumentPullQueryItemSchema,
    MAX_DOCUMENT_PULL_BATCH_ITEMS,
  ),
});

export const QueryDocumentPullsRequestSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryDocumentPullsRequestViewSchema.superRefine((value, context) => {
        if (!Array.isArray(value.items)) return;
        const ids = value.items
          .filter(isPlainObject)
          .map((item) => Reflect.get(item, "documentId"))
          .filter((id): id is string => typeof id === "string");
        if (new Set(ids).size !== ids.length) {
          context.addIssue({
            code: "custom",
            message: "items must not repeat a documentId",
            path: ["items"],
          });
        }
      }),
      QueryDocumentPullsRequestViewSchema,
    ),
    [documentPullQueryRequestUniqueIdsRefinement],
  );

export type QueryDocumentPullsRequest = z.infer<
  typeof QueryDocumentPullsRequestSchema
>;

export function isQueryDocumentPullsRequest(
  value: unknown,
): value is QueryDocumentPullsRequest {
  return QueryDocumentPullsRequestSchema.safeParse(value).success;
}
