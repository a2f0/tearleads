import { expect } from "bun:test";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import { asVerifiedContainerManifest } from "./containers/containerEventWire";
import {
  assembleContainerMoveMutation,
  type ContainerMoveRequestInput,
} from "./containers/containerMutationRotations";
import {
  type StoredContainerMutation,
  withStoredContainerMutation,
} from "./containers/storedContainerMutation";
import {
  createContainerKeyWrap,
  createSignedAccessEvent,
} from "./keyingWriterProjectionKit";

export async function buildContainerMoveRequest(
  input: ContainerMoveRequestInput,
): Promise<ContainerMutationRequest> {
  return assembleContainerMoveMutation({
    ...input,
    buildWraps: (containerKeyEpochId, wrapManifestHash) => [
      createContainerKeyWrap({
        containerKeyEpochId,
        parentKekState: input.destinationParentKekState,
        wrapManifestHash,
      }),
    ],
    signEvent: (eventInput) =>
      createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
    userRecipientKeys: [],
  });
}

export async function moveContainer(
  input: ContainerMoveRequestInput,
): Promise<StoredContainerMutation> {
  const previous = asVerifiedContainerManifest(input.previous);
  const response = await routeApp.request(
    `/containers/${previous.state.containerId}/move`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.signer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(await buildContainerMoveRequest(input)),
    },
  );

  expect(response.status, await response.clone().text()).toBe(200);
  const moved = await response.json();
  if (!isContainerMutationResponse(moved))
    throw new Error("Expected a container move acknowledgement");
  return withStoredContainerMutation(moved);
}
