import type { z } from "zod";
import { loosePlainObject, schemaGuard } from "../../schema";
import { DocumentCreateResponseSchema } from "../documents/documentMutation";
import { TransparencyProofEnvelopeSchema } from "../transparencyProofEnvelope";
import { ContainerMutationResponseSchema } from "./container";

export const ContainerCreateWithMetadataDocumentResponseSchema =
  loosePlainObject({
    container: ContainerMutationResponseSchema,
    metadataDocument: DocumentCreateResponseSchema,
    transparencyProof: TransparencyProofEnvelopeSchema.optional(),
  });

export type ContainerCreateWithMetadataDocumentResponse = z.infer<
  typeof ContainerCreateWithMetadataDocumentResponseSchema
>;

export const isContainerCreateWithMetadataDocumentResponse = schemaGuard(
  ContainerCreateWithMetadataDocumentResponseSchema,
);
