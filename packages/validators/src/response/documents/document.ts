import { z } from "zod";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
} from "../../schema";
import { EffectiveAccessLevelSchema } from "../accessLevel";
import { ReferencedPrincipalStateResponseSchema } from "../principalReference";
import { SyncWatermarkSchema } from "../syncWatermark";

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

export function isListContainerDocumentsResponse(
  value: unknown,
): value is ListContainerDocumentsResponse {
  return ListContainerDocumentsResponseSchema.safeParse(value).success;
}
