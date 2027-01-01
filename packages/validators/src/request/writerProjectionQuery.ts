import { z } from "zod";
import { refinedSchema } from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyArraySchema,
  nonEmptyStringSchema,
  reportIssue,
  schemaGuard,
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
      reportIssue(context, `${label} must not contain duplicates`, field);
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

export const QueryContainerWriterProjectionsRequestSchema = refinedSchema(
  QueryContainerWriterProjectionsRequestViewSchema,
  [containerWriterProjectionQueryRequestUniqueIdsRefinement],
  refineUniqueStrings("containerIds", "containerIds"),
);

export type QueryContainerWriterProjectionsRequest = z.infer<
  typeof QueryContainerWriterProjectionsRequestSchema
>;

export const isQueryContainerWriterProjectionsRequest = schemaGuard(
  QueryContainerWriterProjectionsRequestSchema,
);

const QueryDocumentWriterProjectionsRequestViewSchema = z.strictObject({
  documentIds: boundedNonEmptyArraySchema(
    nonEmptyStringSchema,
    MAX_WRITER_PROJECTION_BATCH_ITEMS,
  ),
  knownCitations: KnownProjectionCitationsRequestSchema.optional(),
});

export const QueryDocumentWriterProjectionsRequestSchema = refinedSchema(
  QueryDocumentWriterProjectionsRequestViewSchema,
  [documentWriterProjectionQueryRequestUniqueIdsRefinement],
  refineUniqueStrings("documentIds", "documentIds"),
);

export type QueryDocumentWriterProjectionsRequest = z.infer<
  typeof QueryDocumentWriterProjectionsRequestSchema
>;

export const isQueryDocumentWriterProjectionsRequest = schemaGuard(
  QueryDocumentWriterProjectionsRequestSchema,
);
