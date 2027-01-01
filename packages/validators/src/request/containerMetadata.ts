import type { z } from "zod";
import { ContainerSystemSlotSchema } from "../containerSystemSlot";
import { containerCreateMetadataSeedRefinement } from "../documentCreateSeedRefinements";
import { refinedSchema } from "../jsonSchema";
import { loosePlainObject, schemaGuard } from "../schema";
import { ContainerMutationRequestSchema } from "./container";
import { DocumentCreateBaseRequestSchema } from "./document";
import {
  DocumentCreateSeedRequestSchema,
  refineDocumentSeed,
} from "./documentCreateSeed";

export const containerCreateWithMetadataDocumentRequestShape = {
  container: ContainerMutationRequestSchema,
  metadataDocument: DocumentCreateBaseRequestSchema,
  systemSlot: ContainerSystemSlotSchema.nullable().optional(),
};

/**
 * The optional seed is the metadata document's first queued update, committed
 * in the create transaction exactly as organization provisioning commits a
 * system container's metadata seed.
 */
export const ContainerCreateWithMetadataDocumentRequestSchema = refinedSchema(
  loosePlainObject({
    ...containerCreateWithMetadataDocumentRequestShape,
    initialMetadataSync: DocumentCreateSeedRequestSchema.optional(),
  }),
  [containerCreateMetadataSeedRefinement],
  (value, context) => {
    refineDocumentSeed(
      value.metadataDocument,
      value.initialMetadataSync,
      context,
      { carrier: "container create metadata", path: "initialMetadataSync" },
    );
  },
);

export type ContainerCreateWithMetadataDocumentRequest = z.infer<
  typeof ContainerCreateWithMetadataDocumentRequestSchema
>;

export const isContainerCreateWithMetadataDocumentRequest = schemaGuard(
  ContainerCreateWithMetadataDocumentRequestSchema,
);
