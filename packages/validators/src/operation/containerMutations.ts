import { z } from "zod";
import { containerCreateMetadataSeedRefinement } from "../documentCreateSeedRefinements";
import { organizationProvisioningContainerKeyringRefinement } from "../organizationProvisioningRefinements";
import { organizationReadModelResponseRuntimeRefinements } from "../organizationReadModelRefinements";
import {
  ContainerCreateWithMetadataDocumentRequestSchema,
  ContainerDeleteRequestSchema,
  ContainerMutationRequestSchema,
  ContainerReciteRequestSchema,
  ContainerRotationRequestSchema,
  isContainerCreateWithMetadataDocumentRequest,
  isContainerMutationRequest,
  isContainerRotationRequest,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
  OrganizationReadModelHeldCursorQuerySchema,
} from "../request";
import {
  ContainerCreateWithMetadataDocumentResponseSchema,
  ContainerDeleteResponseSchema,
  ContainerMutationFailureResponseSchema,
  ContainerNotFoundErrorResponseSchema,
  ContainerReciteResponseSchema,
  ContainerRotationFailureResponseSchema,
  ContainerRotationResponseSchema,
  ContainerShareResponseSchema,
  isContainerCreateWithMetadataDocumentResponse,
  isContainerRotationResponse,
  isContainerShareResponse,
} from "../response";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";

const EmptyContainerMutationPathParamsSchema = z.strictObject({});

export const ContainerMutationPathParamsSchema = z.strictObject({
  containerId: z.string(),
});

export type ContainerMutationPathParams = z.infer<
  typeof ContainerMutationPathParamsSchema
>;

const containerMutationFailures = operationFailures(
  [400, 401, 402, 403, 404, 409, 500],
  { 409: ContainerMutationFailureResponseSchema },
);

const containerRotationFailures = operationFailures(
  [400, 401, 402, 403, 404, 409, 500],
  { 409: ContainerRotationFailureResponseSchema },
);

const containerMutationRuntimeRefinements = [
  organizationProvisioningContainerKeyringRefinement,
] as const;

export const createContainerWithMetadataDocumentOperation = defineJsonOperation(
  {
    auth: "session",
    body: ContainerCreateWithMetadataDocumentRequestSchema,
    ...operationFailures([400, 401, 402, 403, 404, 409, 500, 503], {
      409: ContainerMutationFailureResponseSchema,
    }),
    headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
    id: "containers.withMetadataDocument.create",
    summary: "Create a container with its metadata document",
    description:
      "Creates a container and its encrypted metadata document in one transaction, optionally seeding the document's first update. Requires write access to the parent container, or admin access for a system container; a 409 `container_manifest_already_exists` lets the client adopt a retried create, a stale parent returns 409 `container_mutation_state_stale`, a taken system slot returns an uncoded 409 with `systemSlotTaken: true`, an id reserved by a billing purge returns an uncoded 409 to any other user that the client must not adopt, and a 409 `document_manifest_already_exists` may have rolled the new container back so clients treat it as terminal unless they verify both artifacts. A 503 response may follow a committed create when post-commit transparency proof assembly is unavailable; recover by querying container listings or writer projections before retrying.",
    method: "POST",
    params: EmptyContainerMutationPathParamsSchema,
    path: "/containers/with-metadata-document",
    responses: { 200: ContainerCreateWithMetadataDocumentResponseSchema },
    runtimeRefinements: [
      ...containerMutationRuntimeRefinements,
      containerCreateMetadataSeedRefinement,
      ...transparencyProofOperationRefinements,
    ],
  },
);

/**
 * Rekey, revoke, and move mint a new key epoch, so they alone may carry the
 * descendant rekeys that must commit with them.
 */
function defineContainerRotationOperation<
  const Id extends string,
  const Path extends `/${string}`,
>(input: {
  readonly id: Id;
  readonly path: Path;
  readonly summary: string;
  readonly description: string;
}) {
  return defineJsonOperation({
    auth: "session",
    body: ContainerRotationRequestSchema,
    ...containerRotationFailures,
    headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
    id: input.id,
    summary: input.summary,
    description: input.description,
    method: "POST",
    params: ContainerMutationPathParamsSchema,
    path: input.path,
    responses: { 200: ContainerRotationResponseSchema },
    runtimeRefinements: [
      ...containerMutationRuntimeRefinements,
      ...transparencyProofOperationRefinements,
    ],
  });
}

export const shareContainerOperation = defineJsonOperation({
  auth: "session",
  body: ContainerMutationRequestSchema,
  ...containerMutationFailures,
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "containers.share",
  summary: "Share a container",
  description:
    "Adds or changes a user or group grant on a container through a signed `container.grant` event, wrapping the current container KEK to the new recipients. Requires admin access through the container's path. Cited heads must be current: a stale container head returns 409 `container_mutation_state_stale`, and a stale principal policy returns 409 `principal_policy_stale` with the current heads. When `readModelCursor` names the read-model head the share's grants stamp advanced from, the response carries the read-model delta a feed read from that cursor returns. A 503 response may follow a committed share when post-commit transparency proof assembly is unavailable; because resending the same signed mutation then cites a stale head (409), recover by refetching the container writer projection.",
  method: "POST",
  params: ContainerMutationPathParamsSchema,
  path: "/containers/{containerId}/share",
  query: OrganizationReadModelHeldCursorQuerySchema,
  responses: { 200: ContainerShareResponseSchema },
  runtimeRefinements: [
    ...containerMutationRuntimeRefinements,
    ...organizationReadModelResponseRuntimeRefinements,
    ...transparencyProofOperationRefinements,
  ],
});

export const reciteContainerOperation = defineJsonOperation({
  auth: "session",
  body: ContainerReciteRequestSchema,
  ...containerMutationFailures,
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "containers.recite",
  summary: "Re-cite a held container's current ancestor path",
  description:
    "Advances a container's access manifest so it cites its ancestors' current heads, without changing grants, keys, or parent. Clients call it after changing an ancestor so descendants they already hold stop citing superseded heads. Requires admin access; after 512 epochs the container no longer accepts re-citations. A 503 response may follow a committed re-citation when post-commit transparency proof assembly is unavailable; because resending the same signed mutation then cites a stale head (409), recover by refetching the container writer projection.",
  method: "POST",
  params: ContainerMutationPathParamsSchema,
  path: "/containers/{containerId}/recite",
  responses: { 200: ContainerReciteResponseSchema },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const revokeContainerOperation = defineContainerRotationOperation({
  id: "containers.revoke",
  summary: "Revoke a container grant",
  description:
    "Removes a grant from a container through a signed `container.revoke` event and rotates the container KEK so the removed principal cannot read later content. The request carries the new KEK epoch, its predecessor bridge, and the re-sealed container KEK keyring. Requires admin access; stale cited heads return 409. A 503 response may follow a committed revocation when post-commit transparency proof assembly is unavailable; because resending the same signed rotation then cites a stale head (409), recover by refetching the container writer projection.",
  path: "/containers/{containerId}/revoke",
});

export const rekeyContainerOperation = defineContainerRotationOperation({
  id: "containers.rekey",
  summary: "Rekey a container",
  description:
    "Rotates a container's KEK to a new epoch without changing grants, carrying the predecessor bridge and the re-sealed container KEK keyring. Requires write access. Stale cited heads return 409, and epochs above 65536 are refused. A 503 response may follow a committed rekey when post-commit transparency proof assembly is unavailable; because resending the same signed rotation then cites a stale head (409), recover by refetching the container writer projection.",
  path: "/containers/{containerId}/rekey",
});

export const moveContainerOperation = defineContainerRotationOperation({
  id: "containers.move",
  summary: "Move a container",
  description:
    "Moves a container under a new parent through a signed `container.move` event and rotates its container KEK. Requires admin access at the source and write access at the destination; root and system containers cannot move. Moving into Trash is an ordinary move and can be undone. A 503 response may follow a committed move when post-commit transparency proof assembly is unavailable; because resending the same signed rotation then cites a stale head (409), recover by refetching the container writer projection.",
  path: "/containers/{containerId}/move",
});

export const deleteContainerOperation = defineJsonOperation({
  auth: "session",
  body: ContainerDeleteRequestSchema,
  ...operationFailures([400, 401, 402, 403, 404, 409, 500], {
    404: ContainerNotFoundErrorResponseSchema,
    409: ContainerMutationFailureResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "containers.delete",
  summary: "Delete a container",
  description:
    "Deletes an empty folder: a container with no child containers and no linked user documents, along with its own metadata document. A signed `container.delete` event cites its exact current path, and the API keeps the event as proof that an admin wanted the folder gone. Requires admin access through that path; root and system containers cannot be deleted. Peers learn of the deletion from a sync tombstone. A stale path returns 409 `container_mutation_state_stale`, and an unknown container, such as one that is already deleted, returns 404 `container_not_found`. A 503 response may follow a committed deletion when post-commit transparency proof assembly is unavailable; because retrying returns 404 `container_not_found`, recover by refetching container listings or deletion proofs via `POST /containers/writer-projections/query`.",
  method: "POST",
  params: ContainerMutationPathParamsSchema,
  path: "/containers/{containerId}/delete",
  responses: { 200: ContainerDeleteResponseSchema },
  runtimeRefinements: [...transparencyProofOperationRefinements],
});

export const isContainerMutationOperationRequest = isContainerMutationRequest;
export const isShareContainerOperationResponse = isContainerShareResponse;
export const isContainerRotationOperationRequest = isContainerRotationRequest;
export const isContainerRotationOperationResponse = isContainerRotationResponse;
export const isCreateContainerWithMetadataDocumentOperationRequest =
  isContainerCreateWithMetadataDocumentRequest;
export const isCreateContainerWithMetadataDocumentOperationResponse =
  isContainerCreateWithMetadataDocumentResponse;
