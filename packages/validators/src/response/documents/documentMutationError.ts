import { z } from "zod";
import { CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE } from "../containers/containerCarriedRekeyLimitError";
import { CONTAINER_UNAVAILABLE_ERROR_CODE } from "../containers/containerUnavailableError";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DocumentSyncErrorCodeSchema,
} from "../documentSyncError";

export const DOCUMENT_MUTATION_ERROR_CODES = {
  // Shared with container mutations and group policy commits: adding this
  // multi-container link would push the organization's non-root structural
  // carry-node count past `MAX_STAGED_CARRIED_REKEYS`.
  carriedRekeyLimitReached: CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE,
  // Shared with container mutations: the cited container path element has no
  // live row. Registered once here because the container envelope unions this
  // schema (see ContainerMutationErrorCodeSchema).
  containerUnavailable: CONTAINER_UNAVAILABLE_ERROR_CODE,
  // A link or unlink's blob rewraps do not name exactly the document's active
  // bindings. The client lists the attachments and retries; the binding check
  // at commit stays authoritative on the server.
  linkAttachmentsChanged: "document_link_attachments_changed",
  manifestAlreadyExists: "document_manifest_already_exists",
} as const;

export const DocumentMutationBehaviorErrorCodeSchema = z.literal([
  DOCUMENT_MUTATION_ERROR_CODES.manifestAlreadyExists,
]);

export const DocumentMutationErrorCodeSchema = z.union([
  DocumentMutationBehaviorErrorCodeSchema,
  DocumentSyncErrorCodeSchema,
  z.literal(DOCUMENT_NOT_FOUND_ERROR_CODE),
  z.literal(DOCUMENT_MUTATION_ERROR_CODES.containerUnavailable),
  z.literal(DOCUMENT_MUTATION_ERROR_CODES.linkAttachmentsChanged),
  z.literal(DOCUMENT_MUTATION_ERROR_CODES.carriedRekeyLimitReached),
]);

export type DocumentMutationErrorCode = z.infer<
  typeof DocumentMutationErrorCodeSchema
>;

/**
 * Document mutations retain uncoded terminal diagnostics while constraining
 * every behavior-bearing code to the shared registry above.
 */
export const DocumentMutationFailureResponseSchema = z.looseObject({
  code: DocumentMutationErrorCodeSchema.optional(),
  error: z.string().min(1),
});

export type DocumentMutationFailureResponse = z.infer<
  typeof DocumentMutationFailureResponseSchema
>;
