import type {
  AccessEvent,
  ContainerAccessEventBody,
  ContainerAccessManifestState,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import {
  computeAccessEventHash,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  deriveContainerAccessManifest,
  verifyContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  asVerifiedContainerManifest,
  buildRekeyRequest,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerMutationRotations";
import { buildRootContainerRekeyMutation } from "./containerRekey";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "./servedWriterProjection";

interface FetchedContainerProjection {
  readonly bundle: AccessManifestBundleWire;
  readonly containerKeks: readonly VerifiedContainerKekState[];
  readonly kekState: VerifiedContainerKekState;
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly path: readonly AccessManifestBundleWire[];
  readonly projection: ContainerWriterProjectionResponse;
}

export interface BuiltRotationWithState {
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
  readonly path?: readonly AccessManifestBundleWire[];
  readonly request: ContainerMutationRequest;
}

export async function fetchContainerProjection(
  user: TestUser,
  containerId: string,
): Promise<FetchedContainerProjection> {
  const response = await queryContainerWriterProjectionRequest(
    containerId,
    user.token,
  );
  if (response.status !== 200) {
    throw new Error(
      `Container projection query failed (${response.status}): ${await response.text()}`,
    );
  }
  const projection = decodeServedContainerProjection(await response.json());
  const path =
    projection.path as unknown as readonly AccessManifestBundleWire[];
  const containerKeks =
    projection.containerKeks as unknown as readonly VerifiedContainerKekState[];
  const bundle = path.at(-1);
  const kekState = containerKeks.at(-1);
  if (!bundle || !kekState) {
    throw new Error(`Incomplete container projection for ${containerId}`);
  }
  return {
    bundle,
    containerKeks,
    kekState,
    parentKekState: containerKeks.at(-2) ?? null,
    path,
    projection,
  };
}

function nextStateForRotation(
  previousState: ContainerAccessManifestState,
  previousManifestHash: string,
  eventHash: string,
  body: ContainerAccessEventBody,
): ContainerAccessManifestState {
  if (body.eventType === "container.rekey") {
    return {
      ...previousState,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
      epoch: previousState.epoch + 1,
      eventHash,
      parentManifestHash: body.parentManifestHash,
      previousManifestHash,
      referencedPrincipalHeads: body.referencedPrincipalHeads,
      referencedUserDeviceHeads: body.referencedUserDeviceHeads,
    };
  }
  if (body.eventType === "container.revoke") {
    return {
      ...previousState,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
      directGrants: previousState.directGrants.filter(
        (grant) =>
          grant.subjectType !== body.subjectType ||
          grant.subjectId !== body.subjectId,
      ),
      epoch: previousState.epoch + 1,
      eventHash,
      parentManifestHash: body.parentManifestHash,
      previousManifestHash,
      referencedPrincipalHeads: previousState.referencedPrincipalHeads.filter(
        (head) =>
          head.principalType !== body.subjectType ||
          head.principalId !== body.subjectId,
      ),
      referencedUserDeviceHeads: body.referencedUserDeviceHeads,
    };
  }
  if (body.eventType === "container.move") {
    return {
      ...previousState,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
      epoch: previousState.epoch + 1,
      eventHash,
      parentContainerId: body.parentContainerId,
      parentManifestHash: body.parentManifestHash,
      previousManifestHash,
      referencedUserDeviceHeads: body.referencedUserDeviceHeads,
    };
  }
  throw new Error(`Unsupported rotation eventType: ${body.eventType}`);
}

export async function deriveRotatedContainerState(input: {
  readonly parentBundle?: AccessManifestBundleWire | null;
  readonly parentKekState?: VerifiedContainerKekState | null;
  readonly paths: readonly (readonly AccessManifestBundleWire[])[];
  readonly previous: AccessManifestBundleWire;
  readonly request: ContainerMutationRequest;
}): Promise<BuiltRotationWithState> {
  const prev = asVerifiedContainerManifest(input.previous);
  const event = input.request.event as unknown as AccessEvent;
  const body = input.request.body as unknown as ContainerAccessEventBody;
  const eventHash = await computeAccessEventHash(event);
  const state = nextStateForRotation(
    prev.state,
    input.previous.manifestHash,
    eventHash,
    body,
  );
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  if (manifestHash !== input.request.expectedManifestHash) {
    throw new Error("Derived rotation manifestHash does not match request");
  }
  const bundle: AccessManifestBundleWire = {
    event: {
      body: input.request.body as unknown as Record<string, unknown>,
      event: input.request.event,
      eventHash,
    } as unknown as Record<string, unknown>,
    manifest: manifest as unknown as Record<string, unknown>,
    manifestHash,
    state: state as unknown as Record<string, unknown>,
  };
  const principalPolicies: readonly VerifiedPrincipalPolicy[] =
    await loadPrincipalPoliciesForContainerPaths(input.paths);
  const verifiedKek = await verifyContainerKekState({
    containerManifest: asVerifiedContainerManifest(bundle),
    keyEpoch: input.request.keyEpoch as unknown as ContainerKeyEpoch,
    ...(input.parentKekState ? { parentKekState: input.parentKekState } : {}),
    ...(input.parentBundle
      ? {
          parentManifestHistory: [
            asVerifiedContainerManifest(input.parentBundle),
          ],
        }
      : {}),
    principalPolicies,
    userRecipientKeys:
      (input.request
        .userRecipientKeys as unknown as ContainerUserRecipientKey[]) ?? [],
    wraps: input.request.wraps as unknown as ContainerKeyWrap[],
  });
  if (!verifiedKek.ok) {
    throw verifiedKek.error;
  }
  return {
    bundle,
    kekState: verifiedKek.value,
    request: input.request,
  };
}

export async function buildBareRekeyMutation(
  signer: TestUser,
  containerId: string,
): Promise<BuiltRotationWithState> {
  const fetched = await fetchContainerProjection(signer, containerId);
  if (fetched.path.length === 1) {
    const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
      fetched.path,
    ]);
    const priorEpochCount = Math.max(0, fetched.kekState.containerKeyEpoch - 1);
    // Pure-API fixtures only verify root keyring commitments by epoch-id hash,
    // not historical payload unwrapping, so deterministic bytes per prior epoch
    // satisfy buildRootContainerRekeyMutation without storing plaintext KEKs.
    const keyringEntries = await Promise.all(
      Array.from({ length: priorEpochCount }, async (_, index) => {
        const keyMaterial = new Uint8Array(
          new Bun.CryptoHasher("sha256")
            .update(`root-keyring:${containerId}:${index + 1}`)
            .digest(),
        );
        return {
          containerKeyEpochId: await computeContainerKekMaterialId({
            containerId,
            keyEpoch: index + 1,
            keyMaterial,
          }),
          keyMaterial,
        };
      }),
    );
    const built = await buildRootContainerRekeyMutation({
      previous: {
        bundle: fetched.bundle,
        kekState: fetched.kekState,
        keyringEntries,
        principalPolicies,
      },
      signer,
    });
    return {
      bundle: built.bundle,
      kekState: built.kekState,
      request: built.request,
    };
  }
  if (!fetched.parentKekState) {
    throw new Error(`Missing parent KEK state for ${containerId}`);
  }
  const request = await buildRekeyRequest({
    parentKekState: fetched.parentKekState,
    previous: fetched.bundle,
    previousContainerPath: fetched.path,
    previousKekState: fetched.kekState,
    signer,
  });
  return deriveRotatedContainerState({
    parentBundle: fetched.path.at(-2) ?? null,
    parentKekState: fetched.parentKekState,
    paths: [fetched.path],
    previous: fetched.bundle,
    request,
  });
}
