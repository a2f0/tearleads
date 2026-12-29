import type { z } from "zod";
import { loosePlainObject } from "../schema";
import { ContainerMutationResponseSchema } from "./container";
import { DocumentCreateResponseSchema } from "./documentMutation";
import { TransparencyProofEnvelopeSchema } from "./transparencyProofEnvelope";

export const ContainerCreateWithMetadataDocumentResponseSchema =
  loosePlainObject({
    container: ContainerMutationResponseSchema,
    metadataDocument: DocumentCreateResponseSchema,
    transparencyProof: TransparencyProofEnvelopeSchema.optional(),
  });

export type ContainerCreateWithMetadataDocumentResponse = z.infer<
  typeof ContainerCreateWithMetadataDocumentResponseSchema
>;

export function isContainerCreateWithMetadataDocumentResponse(
  value: unknown,
): value is ContainerCreateWithMetadataDocumentResponse {
  return ContainerCreateWithMetadataDocumentResponseSchema.safeParse(value)
    .success;
}
