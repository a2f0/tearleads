import { z } from "zod";
import { refinedSchema } from "../jsonSchema";
import { organizationProvisioningCommittedUpdateIdsRefinement } from "../organizationProvisioningRefinements";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  reportIssue,
  schemaGuard,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "../schema";
import { OrganizationReplacementAuthorizationSchema } from "../util/organizationReplacement";
import { ContainerCreateWithMetadataDocumentResponseSchema } from "./containers/containerMetadata";
import { DocumentCreateResponseSchema } from "./documents/documentMutation";
import { OrganizationReadModelSnapshotSchema } from "./organizationReadModel";
import { TransparencyProofEnvelopeSchema } from "./transparencyProofEnvelope";

/**
 * The bootstrapped state of a freshly provisioned organization: the ids and
 * signed personal and organization metadata roots the client needs to open the
 * organization locally, plus the optional roster/organization profile artifacts.
 *
 * Shared by user registration (which additionally issues an auth challenge, see
 * {@link RegistrationResponse}) and creating an additional organization for an
 * already-authenticated user ({@link CreateOrganizationResponse}).
 */
const committedUpdateIdsSchema = arraySchema(uuidV4StringSchema);

export const organizationProvisioningResponseShape = {
  committedCoreMetadataUpdateIds: committedUpdateIdsSchema,
  committedProfileUpdateIds: committedUpdateIdsSchema,
  organizationId: z.string(),
  organizationMetadataContainer:
    ContainerCreateWithMetadataDocumentResponseSchema,
  organizationMetadataContainerId: z.string(),
  organizationProfileDocument: DocumentCreateResponseSchema.optional(),
  organizationProfileDocumentId: z.string().optional(),
  readModel: OrganizationReadModelSnapshotSchema.optional(),
  rootBundleDigest: sha256HexStringSchema,
  rootContainerId: z.string(),
  rootMetadataAccessEpoch: z.number(),
  rootMetadataAccessStateHash: nonEmptyStringSchema,
  rootMetadataDocument: DocumentCreateResponseSchema,
  rootMetadataDocumentId: z.string(),
  rosterProfileContainer:
    ContainerCreateWithMetadataDocumentResponseSchema.optional(),
  rosterProfileContainerId: z.string().optional(),
  rosterProfileDocument: DocumentCreateResponseSchema.optional(),
  rosterProfileDocumentId: z.string().optional(),
  systemContainers: arraySchema(
    ContainerCreateWithMetadataDocumentResponseSchema,
  ),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
  userId: z.string(),
} satisfies z.ZodRawShape;

export function addCommittedUpdateIdIssues(
  value: z.output<z.ZodObject<typeof organizationProvisioningResponseShape>>,
  context: z.core.$RefinementCtx<unknown>,
): void {
  for (const key of [
    "committedCoreMetadataUpdateIds",
    "committedProfileUpdateIds",
  ] as const) {
    if (!Array.isArray(value[key])) {
      continue;
    }
    if (new Set(value[key]).size !== value[key].length) {
      reportIssue(context, "committed update ids must be unique", key);
    }
  }
}

export const OrganizationProvisioningResponseSchema = refinedSchema(
  loosePlainObject(organizationProvisioningResponseShape),
  [organizationProvisioningCommittedUpdateIdsRefinement],
  addCommittedUpdateIdIssues,
);

export type OrganizationProvisioningResponse = z.infer<
  typeof OrganizationProvisioningResponseSchema
>;

export const isOrganizationProvisioningResponse = schemaGuard(
  OrganizationProvisioningResponseSchema,
);

/**
 * Response to creating an additional organization for the authenticated user.
 * The user is already registered, so unlike registration this carries no auth
 * challenge. Replacements additionally carry identity-signed recovery intent.
 */
export const CreateOrganizationResponseSchema = refinedSchema(
  loosePlainObject({
    ...organizationProvisioningResponseShape,
    replacementAuthorization:
      OrganizationReplacementAuthorizationSchema.nullable(),
  }),
  [organizationProvisioningCommittedUpdateIdsRefinement],
  addCommittedUpdateIdIssues,
);

export type CreateOrganizationResponse = z.infer<
  typeof CreateOrganizationResponseSchema
>;

export { USER_KEY_EPOCH_STALE_ERROR_CODE } from "./userKeyEpochStaleError";

export const isCreateOrganizationResponse = schemaGuard(
  CreateOrganizationResponseSchema,
);
