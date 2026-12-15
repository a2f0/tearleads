import { test as bunTest, expect } from "bun:test";
import type { VerifiedContainerKekState } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
  ContainerRotationRequest,
} from "@tearleads/validators/request";
import {
  isContainerCreateWithMetadataDocumentResponse,
  isContainerMutationResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "./containerCreateRequests";
import { buildContainerGrantRequest } from "./containerGrantMutation";
import { buildRevokeRequest } from "./containerMutationRotations";
import { buildGrantRequest } from "./containerShareRequests";
import {
  bootstrapRoot,
  type StoredRootFixture,
} from "./keyingWriterProjectionKit";
import { registeredUser } from "./registerUser";
import {
  type StoredContainerMutation,
  withStoredContainerMutation,
} from "./storedContainerMutation";

export const TEST_CONTACTS_SYSTEM_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type TestCallback = () => Promise<void> | void;

export function test(name: string, run: TestCallback): void {
  bunTest(name, run, 10_000);
}

export function accessManifestFromResponse(
  response: StoredContainerMutation,
): AccessManifestBundleWire {
  return response.accessManifest;
}

export function kekStateFromResponse(
  response: StoredContainerMutation,
): VerifiedContainerKekState {
  return response.containerKek as unknown as VerifiedContainerKekState;
}

export async function postMutation(input: {
  readonly path: string;
  readonly request: ContainerMutationRequest | ContainerRotationRequest;
  readonly token: string;
}): Promise<Response> {
  return postJson(input);
}

export async function postJson(input: {
  readonly path: string;
  readonly request: unknown;
  readonly token: string;
}): Promise<Response> {
  return routeApp.request(input.path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.token}`,
    },
    body: JSON.stringify(input.request),
  });
}

export async function deleteContainerForUser(input: {
  readonly containerId: string;
  readonly token: string;
}): Promise<Response> {
  return routeApp.request(`/containers/${input.containerId}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${input.token}`,
    },
  });
}

export async function expectMutationSuccess(
  response: Response,
): Promise<StoredContainerMutation> {
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json();
  expect(isContainerMutationResponse(body)).toBe(true);
  return withStoredContainerMutation(body);
}

export async function createChild(input: {
  readonly containerId?: string;
  readonly metadataDocumentId?: string;
  readonly parent: AccessManifestBundleWire;
  readonly parentContainerPath?: readonly AccessManifestBundleWire[];
  readonly parentKekState: VerifiedContainerKekState;
  readonly signer: TestUser;
}): Promise<StoredContainerMutation> {
  const containerId = input.containerId ?? crypto.randomUUID();
  const container = await buildCreateRequest({
    containerId,
    ...(input.metadataDocumentId === undefined
      ? {}
      : { metadataDocumentId: input.metadataDocumentId }),
    parent: input.parent,
    ...(input.parentContainerPath === undefined
      ? {}
      : { parentContainerPath: input.parentContainerPath }),
    parentKekState: input.parentKekState,
    signer: input.signer,
  });
  const metadataDocument = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest: container,
    parent: input.parent,
    ...(input.parentContainerPath === undefined
      ? {}
      : { parentContainerPath: input.parentContainerPath }),
    signer: input.signer,
  });

  const response = await postJson({
    path: "/containers/with-metadata-document",
    request: { container, metadataDocument },
    token: input.signer.token,
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(isContainerCreateWithMetadataDocumentResponse(body)).toBe(true);
  if (!isContainerCreateWithMetadataDocumentResponse(body)) {
    throw new Error("Expected a container-with-metadata acknowledgement");
  }
  return withStoredContainerMutation(body.container);
}

/** A registered owner's root with one new child, and a second registered user. */
export async function arrangeRootChild(): Promise<{
  readonly child: StoredContainerMutation;
  readonly owner: TestUser;
  readonly recipient: TestUser;
  readonly root: StoredRootFixture;
}> {
  const owner = await registeredUser();
  const recipient = await registeredUser();
  const root = await bootstrapRoot(owner);
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  return { child, owner, recipient, root };
}

/** A container's latest committed mutation and where it sits in the tree. */
export interface ContainerHead {
  /** The manifests above the container, root first. */
  readonly ancestors: readonly AccessManifestBundleWire[];
  readonly head: StoredContainerMutation;
  readonly parentKekState: VerifiedContainerKekState;
}

/** The previous-head fields every mutation of the head signs over. */
export function headRequestBase(input: ContainerHead) {
  const previous = accessManifestFromResponse(input.head);
  return {
    parentKekState: input.parentKekState,
    previous,
    previousContainerPath: [...input.ancestors, previous],
    previousKekState: kekStateFromResponse(input.head),
  };
}

type SignedHeadInput = ContainerHead & { readonly signer: TestUser };

async function commitToHead(
  input: SignedHeadInput,
  operation: "revoke" | "share",
  request: ContainerMutationRequest,
): Promise<StoredContainerMutation> {
  return expectMutationSuccess(
    await postMutation({
      path: `/containers/${input.head.containerId}/${operation}`,
      request,
      token: input.signer.token,
    }),
  );
}

/** Grants `recipient` read access on the head, expecting the commit. */
export async function shareWithUser(
  input: SignedHeadInput & { readonly recipient: TestUser },
): Promise<StoredContainerMutation> {
  const { recipient, signer } = input;
  const base = headRequestBase(input);
  return commitToHead(
    input,
    "share",
    await buildGrantRequest({ ...base, recipient, signer }),
  );
}

/** Revokes `revokedUser`'s direct grant on the head, expecting the commit. */
export async function revokeUser(
  input: SignedHeadInput & { readonly revokedUser: TestUser },
): Promise<StoredContainerMutation> {
  const { revokedUser, signer } = input;
  const base = headRequestBase(input);
  return commitToHead(
    input,
    "revoke",
    await buildRevokeRequest({ ...base, revokedUser, signer }),
  );
}

/** `container` as a fixture that carries `policies`' principal policies. */
export function storedContainerFixture(
  container: StoredContainerMutation,
  policies: Pick<StoredRootFixture, "principalPolicies">,
): StoredRootFixture {
  return {
    bundle: accessManifestFromResponse(container),
    kekState: kekStateFromResponse(container),
    principalPolicies: policies.principalPolicies,
  };
}

/**
 * Grants `recipient` direct `accessLevel` on `container`, expecting the
 * commit, and returns the new head with the container's principal policies.
 */
export async function grantUserAccess(input: {
  readonly accessLevel: "admin" | "write";
  /** The manifests above the container, root first; none for a root. */
  readonly ancestors?: readonly AccessManifestBundleWire[];
  readonly container: StoredRootFixture;
  readonly parentKekState?: VerifiedContainerKekState;
  readonly recipient: TestUser;
  readonly signer: TestUser;
}): Promise<StoredRootFixture> {
  const { container, signer } = input;
  const request = await buildContainerGrantRequest({
    accessLevel: input.accessLevel,
    parentKekState: input.parentKekState ?? null,
    previous: container.bundle,
    previousContainerPath: [...(input.ancestors ?? []), container.bundle],
    previousKekState: container.kekState,
    recipient: input.recipient,
    signer,
  });
  const shared = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${container.kekState.containerId}/share`,
      request,
      token: signer.token,
    }),
  );
  return storedContainerFixture(shared, container);
}
