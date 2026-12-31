import { expect } from "bun:test";
import type {
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import { isContainerCreateWithMetadataDocumentResponse } from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import { buildMetadataDocumentCreateRequest } from "./containers/containerCreateRequests";
import { createTestContainerKekMaterial } from "./containers/containerKekMaterial";
import { assembleContainerCreateRequest } from "./containers/containerMutationWire";
import {
  type StoredContainerMutation,
  withStoredContainerMutation,
} from "./containers/storedContainerMutation";
import {
  createContainerKeyWrap,
  createSignedAccessEvent,
} from "./keyingWriterProjectionKit";

export interface CreateChildContainerInput {
  readonly parent: {
    readonly bundle: AccessManifestBundleWire | VerifiedContainerAccessManifest;
    readonly kekState: VerifiedContainerKekState;
  };
  // The parent's own ancestors, root first; empty when the parent is a root.
  readonly parentPath?: readonly AccessManifestBundleWire[] | undefined;
  readonly signer: TestUser;
}

export async function createChildContainer(
  input: CreateChildContainerInput,
): Promise<StoredContainerMutation> {
  return (await createChildContainerFixture(input)).response;
}

/** A created child plus the plaintext KEK a later grant on it must wrap. */
export async function createChildContainerFixture(
  input: CreateChildContainerInput,
): Promise<{
  readonly containerKeyEpochId: string;
  readonly plaintextKek: Uint8Array;
  readonly response: StoredContainerMutation;
}> {
  const parentBundle = input.parent.bundle as AccessManifestBundleWire;
  const parentContainerPath = [...(input.parentPath ?? []), parentBundle];
  const containerId = crypto.randomUUID();
  const { containerKeyEpochId, plaintextKek } =
    await createTestContainerKekMaterial({
      containerId,
      keyEpoch: 1,
    });
  const request = await assembleContainerCreateRequest({
    buildWraps: (wrapManifestHash) => [
      createContainerKeyWrap({
        containerKeyEpochId,
        parentKekState: input.parent.kekState,
        wrapManifestHash,
      }),
    ],
    containerId,
    containerKeyEpochId,
    dependencyManifestHashes: parentContainerPath.map(
      (bundle) => bundle.manifestHash,
    ),
    metadataDocumentId: crypto.randomUUID(),
    parent: parentBundle,
    parentContainerPath,
    parentKekState: input.parent.kekState,
    signEvent: (eventInput) =>
      createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
    signer: input.signer,
  });
  const metadataDocument = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest: request,
    parent: parentBundle,
    parentContainerPath,
    signer: input.signer,
  });
  const response = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.signer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ container: request, metadataDocument }),
    },
  );

  expect(response.status).toBe(200);
  const created = await response.json();
  if (!isContainerCreateWithMetadataDocumentResponse(created))
    throw new Error("Expected a container-with-metadata acknowledgement");
  return {
    containerKeyEpochId,
    plaintextKek,
    response: await withStoredContainerMutation(created.container),
  };
}
