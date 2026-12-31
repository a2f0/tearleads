import { z } from "zod";
import { documentPullQueryResponseUniqueIdsRefinement } from "../../documentSyncRefinements";
import { isPlainObject } from "../../isPlainObject";
import {
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../../jsonSchema";
import { MAX_DOCUMENT_PULL_BATCH_ITEMS } from "../../request/documentPullQuery";
import { boundedNonEmptyArraySchema } from "../../schema";
import { PaymentRequiredErrorResponseSchema } from "../billing/organizationBilling";
import {
  DocumentNotFoundErrorResponseSchema,
  DocumentSyncErrorResponseSchema,
} from "../documentSyncError";
import { ErrorResponseSchema } from "../error";
import { OrganizationTwoFactorRequiredResponseSchema } from "../organizationTwoFactor";
import { TransparencyProofEnvelopeSchema } from "../transparencyProofEnvelope";
import { DocumentSyncResponseSchema } from "./documentSyncSchema";

export const DocumentPullBatchFailureSchema = z.union([
  z.strictObject({
    body: ErrorResponseSchema,
    status: z.literal(400),
  }),
  z.strictObject({
    body: PaymentRequiredErrorResponseSchema,
    status: z.literal(402),
  }),
  z.strictObject({
    body: z.union([
      OrganizationTwoFactorRequiredResponseSchema,
      ErrorResponseSchema,
    ]),
    status: z.literal(403),
  }),
  z.strictObject({
    body: DocumentNotFoundErrorResponseSchema,
    status: z.literal(404),
  }),
  z.strictObject({
    body: DocumentSyncErrorResponseSchema,
    status: z.literal(409),
  }),
]);

export type DocumentPullBatchFailure = z.infer<
  typeof DocumentPullBatchFailureSchema
>;

export const DocumentPullBatchResultItemSchema = z.union([
  z.strictObject({
    documentId: z.string(),
    sync: DocumentSyncResponseSchema,
  }),
  z.strictObject({
    deferred: z.literal(true),
    documentId: z.string(),
  }),
  z.strictObject({
    documentId: z.string(),
    failure: DocumentPullBatchFailureSchema,
  }),
]);

export type DocumentPullBatchResultItem = z.infer<
  typeof DocumentPullBatchResultItemSchema
>;

const QueryDocumentPullsResponseViewSchema = z.strictObject({
  results: boundedNonEmptyArraySchema(
    DocumentPullBatchResultItemSchema,
    MAX_DOCUMENT_PULL_BATCH_ITEMS,
  ),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export const QueryDocumentPullsResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryDocumentPullsResponseViewSchema.superRefine((value, context) => {
        if (!Array.isArray(value.results)) return;
        const ids = value.results
          .filter(isPlainObject)
          .map((item) => Reflect.get(item, "documentId"))
          .filter((id): id is string => typeof id === "string");
        if (new Set(ids).size !== ids.length) {
          context.addIssue({
            code: "custom",
            message: "results must not repeat a documentId",
            path: ["results"],
          });
        }
      }),
      QueryDocumentPullsResponseViewSchema,
    ),
    [documentPullQueryResponseUniqueIdsRefinement],
  );

export type QueryDocumentPullsResponse = z.infer<
  typeof QueryDocumentPullsResponseSchema
>;

export function isQueryDocumentPullsResponse(
  value: unknown,
): value is QueryDocumentPullsResponse {
  return QueryDocumentPullsResponseSchema.safeParse(value).success;
}
