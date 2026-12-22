import { z } from "zod";
import {
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyArraySchema,
  nonEmptyStringSchema,
  sha256HexStringSchema,
} from "../schema";
import {
  containerWriterProjectionQueryRequestUniqueIdsRefinement,
  documentWriterProjectionQueryRequestUniqueIdsRefinement,
} from "../writerProjectionRefinements";

export const MAX_WRITER_PROJECTION_BATCH_ITEMS = 32;
export const MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS = 512;
export const MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS = 64;

export const KnownProjectionCitationsRequestSchema = z.strictObject({
  directories: arraySchema(
    sha256HexStringSchema,
    MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS,
  ).optional(),
  kekLevels: arraySchema(
    sha256HexStringSchema,
    MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS,
  ).optional(),
  manifests: arraySchema(
    sha256HexStringSchema,
    MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS,
  ).optional(),
});

export type KnownProjectionCitationsRequest = z.infer<
  typeof KnownProjectionCitationsRequestSchema
>;

function refineUniqueStrings(
  field: string,
  label: string,
): (value: Record<string, unknown>, context: z.RefinementCtx) => void {
  return (value, context) => {
    const items = value[field];
    if (!Array.isArray(items)) return;
    if (new Set(items).size !== items.length) {
      context.addIssue({
        code: "custom",
        message: `${label} must not contain duplicates`,
        path: [field],
      });
    }
  };
}

const QueryContainerWriterProjectionsRequestViewSchema = z.strictObject({
  containerIds: boundedNonEmptyArraySchema(
    nonEmptyStringSchema,
    MAX_WRITER_PROJECTION_BATCH_ITEMS,
  ),
  includeDeletionProofs: z.boolean().optional(),
  includeMetadataDocument: z.boolean().optional(),
  knownCitations: KnownProjectionCitationsRequestSchema.optional(),
});

export const QueryContainerWriterProjectionsRequestSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryContainerWriterProjectionsRequestViewSchema.superRefine(
        refineUniqueStrings("containerIds", "containerIds"),
      ),
      QueryContainerWriterProjectionsRequestViewSchema,
    ),
    [containerWriterProjectionQueryRequestUniqueIdsRefinement],
  );

export type QueryContainerWriterProjectionsRequest = z.infer<
  typeof QueryContainerWriterProjectionsRequestSchema
>;

export function isQueryContainerWriterProjectionsRequest(
  value: unknown,
): value is QueryContainerWriterProjectionsRequest {
  return QueryContainerWriterProjectionsRequestSchema.safeParse(value).success;
}

const QueryDocumentWriterProjectionsRequestViewSchema = z.strictObject({
  documentIds: boundedNonEmptyArraySchema(
    nonEmptyStringSchema,
    MAX_WRITER_PROJECTION_BATCH_ITEMS,
  ),
  knownCitations: KnownProjectionCitationsRequestSchema.optional(),
});

export const QueryDocumentWriterProjectionsRequestSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryDocumentWriterProjectionsRequestViewSchema.superRefine(
        refineUniqueStrings("documentIds", "documentIds"),
      ),
      QueryDocumentWriterProjectionsRequestViewSchema,
    ),
    [documentWriterProjectionQueryRequestUniqueIdsRefinement],
  );

export type QueryDocumentWriterProjectionsRequest = z.infer<
  typeof QueryDocumentWriterProjectionsRequestSchema
>;

export function isQueryDocumentWriterProjectionsRequest(
  value: unknown,
): value is QueryDocumentWriterProjectionsRequest {
  return QueryDocumentWriterProjectionsRequestSchema.safeParse(value).success;
}
