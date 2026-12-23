import type {
  ContainerAccessEventBody,
  ContainerDeleteAccessEventBody,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerDeleteRequest,
} from "@tearleads/validators/request";
import { postJson } from "./containerMutationRoutes";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
} from "./keyingWriterProjectionKit";
import { fetchContainerProjection } from "./pureApiContainerState";

/**
 * A deletion of the last container of `path`, which is given root first. `altered`
 * is what the signer states in the event instead.
 */
export async function buildContainerDeleteRequest(input: {
  readonly altered?: Partial<
    Pick<
      Parameters<typeof createSignedAccessEvent>[0],
      "dependencyManifestHashes" | "organizationId" | "previousManifestHash"
    >
  >;
  readonly path: readonly AccessManifestBundleWire[];
  readonly signer: TestUser;
}): Promise<ContainerDeleteRequest> {
  const target = input.path.at(-1);
  if (!target) throw new Error("Expected a container to delete");
  const { containerId, organizationId } =
    asVerifiedContainerManifest(target).state;
  const hashes = input.path.map((bundle) => bundle.manifestHash);
  const body: ContainerDeleteAccessEventBody = {
    authorizingContainerManifestHashes: hashes,
    eventType: "container.delete",
  };
  const { event } = await createSignedAccessEvent({
    body: body as unknown as ContainerAccessEventBody,
    dependencyManifestHashes: hashes,
    objectId: containerId,
    objectKind: "container",
    organizationId,
    previousManifestHash: target.manifestHash,
    signer: input.signer,
    ...input.altered,
  });
  return { body, event: { ...event } };
}

export function postContainerDelete(
  containerId: string,
  user: TestUser,
  request: ContainerDeleteRequest,
) {
  return postJson({
    path: `/containers/${containerId}/delete`,
    request,
    token: user.token,
  });
}

/** Signs the deletion of the container in the place that `user` reads now. */
export async function signContainerDelete(
  containerId: string,
  user: TestUser,
): Promise<ContainerDeleteRequest> {
  const { path } = await fetchContainerProjection(user, containerId);
  return buildContainerDeleteRequest({ path, signer: user });
}

/** Deletes the container as an admin's client does: reads, signs and sends. */
export async function deleteContainerAs(
  containerId: string,
  user: TestUser,
): Promise<Response> {
  const request = await signContainerDelete(containerId, user);
  return postContainerDelete(containerId, user, request);
}
