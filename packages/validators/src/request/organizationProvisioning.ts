import { z } from "zod";
import { refinedSchema } from "../jsonSchema";
import {
  organizationProvisioningContainerSeedRefinement,
  organizationProvisioningDocumentSeedRefinement,
} from "../organizationProvisioningRefinements";
import {
  arraySchema,
  loosePlainObject,
  schemaGuard,
  uuidV4StringSchema,
} from "../schema";
import { OrganizationReplacementAuthorizationSchema } from "../util/organizationReplacement";
import { ContainerMutationRequestSchema } from "./container";
import { containerCreateWithMetadataDocumentRequestShape } from "./containerMetadata";
import { documentCreateRequestShape } from "./document";
import {
  DocumentCreateSeedRequestSchema,
  refineDocumentSeed,
} from "./documentCreateSeed";
import { CreateOrganizationGroupRequestSchema } from "./organization";
import { OrganizationPrincipalPolicyRequestSchema } from "./principal";

/**
 * A built-in or app-owned system container whose encrypted initial metadata
 * body is committed in the same transaction as the organization and document
 * shell.
 */
const provisionedSystemContainerRequestShape = {
  ...containerCreateWithMetadataDocumentRequestShape,
  initialMetadataSync: DocumentCreateSeedRequestSchema,
};

/**
 * A document whose encrypted initial body is committed with its manifest in the
 * organization-provisioning transaction.
 */
const provisionedDocumentRequestShape = {
  ...documentCreateRequestShape,
  initialSync: DocumentCreateSeedRequestSchema,
};

export const ProvisionedDocumentRequestSchema = refinedSchema(
  loosePlainObject(provisionedDocumentRequestShape),
  [organizationProvisioningDocumentSeedRefinement],
  (value, context) => {
    refineDocumentSeed(value, value.initialSync, context, {
      carrier: "provisioned document",
      path: "initialSync",
    });
  },
);

export type ProvisionedDocumentRequest = z.infer<
  typeof ProvisionedDocumentRequestSchema
>;

export const ProvisionedSystemContainerRequestSchema = refinedSchema(
  loosePlainObject(provisionedSystemContainerRequestShape),
  [organizationProvisioningContainerSeedRefinement],
  (value, context) => {
    refineDocumentSeed(
      value.metadataDocument,
      value.initialMetadataSync,
      context,
      {
        carrier: "provisioned system-container metadata",
        path: "initialMetadataSync",
      },
    );
  },
);

export type ProvisionedSystemContainerRequest = z.infer<
  typeof ProvisionedSystemContainerRequestSchema
>;

export const isProvisionedDocumentRequest = schemaGuard(
  ProvisionedDocumentRequestSchema,
);

export const isProvisionedSystemContainerRequest = schemaGuard(
  ProvisionedSystemContainerRequestSchema,
);

/**
 * The client-signed artifacts required to bootstrap a fresh organization: the
 * organization + admin/member group policies, the signed root container and its
 * metadata document, the organization metadata root, and the optional
 * roster/organization profile documents.
 *
 * This is the shared shape between user registration (which bootstraps the
 * user's personal organization) and creating an additional organization for an
 * existing user. Registration additionally carries the new user's public key
 * material (see {@link RegistrationRequest}); creating an additional
 * organization reuses the caller's existing keys, so it needs only this base.
 */
export const organizationProvisioningRequestShape = {
  initialAdminGroup: CreateOrganizationGroupRequestSchema,
  initialMemberGroup: CreateOrganizationGroupRequestSchema,
  initialOrganizationMetadataContainer: ProvisionedSystemContainerRequestSchema,
  initialOrganizationPolicy: OrganizationPrincipalPolicyRequestSchema,
  initialOrganizationProfileDocument:
    ProvisionedDocumentRequestSchema.optional(),
  initialRootContainer: ContainerMutationRequestSchema,
  initialRootMetadataDocument: ProvisionedDocumentRequestSchema,
  initialRosterProfileContainer:
    ProvisionedSystemContainerRequestSchema.optional(),
  initialRosterProfileDocument: ProvisionedDocumentRequestSchema.optional(),
  initialSystemContainers: arraySchema(
    ProvisionedSystemContainerRequestSchema,
  ).optional(),
  organizationId: uuidV4StringSchema,
  rootContainerId: uuidV4StringSchema,
  userId: uuidV4StringSchema,
} satisfies z.ZodRawShape;

export const OrganizationProvisioningRequestSchema = loosePlainObject(
  organizationProvisioningRequestShape,
);

export type OrganizationProvisioningRequest = z.infer<
  typeof OrganizationProvisioningRequestSchema
>;

export const isOrganizationProvisioningRequest = schemaGuard(
  OrganizationProvisioningRequestSchema,
);

/**
 * Request to create an additional organization for the authenticated user. The
 * caller re-signs the same provisioning artifacts as registration, but with
 * their existing identity keys, so the request is exactly an
 * {@link OrganizationProvisioningRequest} where `userId` is the caller.
 */
export const CreateOrganizationRequestSchema = loosePlainObject({
  ...organizationProvisioningRequestShape,
  replacementAuthorization:
    OrganizationReplacementAuthorizationSchema.optional(),
  /**
   * Marks this fresh organization as the durable destination for one native
   * subscription restore. The server records and later verifies this intent;
   * ordinary existing organizations cannot be used as restore destinations.
   */
  nativeSubscriptionRestore: z.literal(true).optional(),
  /**
   * Completes a previously provisioned personal-organization replacement
   * after the client has committed its local remote-state reset. The server
   * rechecks replacement ownership and sync eligibility before moving the
   * user's default-organization pointer.
   */
  finalizeReplacement: z.boolean().optional(),
  /**
   * Purged personal organization this fresh organization replaces. The server
   * accepts this only after the old organization's purge is complete. The
   * default pointer moves only on a later `finalizeReplacement` replay.
   */
  replacesOrganizationId: uuidV4StringSchema.optional(),
});

export type CreateOrganizationRequest = z.infer<
  typeof CreateOrganizationRequestSchema
>;

export const isCreateOrganizationRequest = schemaGuard(
  CreateOrganizationRequestSchema,
);
