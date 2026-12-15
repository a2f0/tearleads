import type {
  ContainerGrantSubjectType,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  CONTAINER_MUTATION_ERROR_CODES,
  type ContainerMutationResponse,
  type ContainerRotationResponse,
  isContainerMutationResponse,
  isContainerRotationResponse,
} from "@tearleads/validators/response";
import { buildContainerGrantRequest } from "./containerGrantMutation";
import {
  asVerifiedContainerManifest,
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "./containerMutationRotations";
import { createChild, postMutation } from "./containerMutationRoutes";
import {
  type BuiltRotationWithState,
  buildBareRekeyMutation,
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "./pureApiContainerState";

export {
  buildBareRekeyMutation,
  deriveRotatedContainerState,
  fetchContainerProjection,
};

function readRequiredContainerIds(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null) return null;
  if (
    Reflect.get(body, "code") !==
    CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired
  ) {
    return null;
  }
  const ids = Reflect.get(body, "requiredContainerIds");
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    return null;
  }
  return ids;
}

async function buildCarriedDescendantRekeys(input: {
  readonly requiredContainerIds: readonly string[];
  readonly rotatedBundles: ReadonlyMap<string, AccessManifestBundleWire>;
  readonly rotatedKeks: ReadonlyMap<string, VerifiedContainerKekState>;
  readonly rotatedPaths?: ReadonlyMap<
    string,
    readonly AccessManifestBundleWire[]
  >;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest[]> {
  const projections = await Promise.all(
    input.requiredContainerIds.map(async (containerId) => ({
      containerId,
      fetched: await fetchContainerProjection(input.signer, containerId),
    })),
  );
  // Process shallower ancestors before deeper descendants so each child cites
  // its already-rotated parent's new manifest and KEK epoch.
  projections.sort((a, b) => a.fetched.path.length - b.fetched.path.length);

  const bundles = new Map(input.rotatedBundles);
  const keks = new Map(input.rotatedKeks);
  const paths = new Map(input.rotatedPaths ?? []);
  const carried: ContainerMutationRequest[] = [];

  for (const { containerId, fetched } of projections) {
    let updatedPath: readonly AccessManifestBundleWire[] = fetched.path;
    for (let index = updatedPath.length - 2; index >= 0; index -= 1) {
      const entry = updatedPath[index];
      if (!entry) continue;
      const ancestorId = asVerifiedContainerManifest(entry).state.containerId;
      const replacedPrefix = paths.get(ancestorId);
      if (replacedPrefix) {
        updatedPath = [...replacedPrefix, ...updatedPath.slice(index + 1)];
        break;
      }
    }
    updatedPath = updatedPath.map((entry) => {
      const id = asVerifiedContainerManifest(entry).state.containerId;
      return bundles.get(id) ?? entry;
    });
    const parentEntry = updatedPath.at(-2);
    const parentId = parentEntry
      ? asVerifiedContainerManifest(parentEntry).state.containerId
      : null;
    const parentKekState =
      (parentId ? keks.get(parentId) : null) ?? fetched.parentKekState;
    if (!parentKekState) {
      throw new Error(`Missing parent KEK state for carried ${containerId}`);
    }
    const request = await buildRekeyRequest({
      parentKekState,
      previous: fetched.bundle,
      previousContainerPath: updatedPath,
      previousKekState: fetched.kekState,
      signer: input.signer,
    });
    const rotated = await deriveRotatedContainerState({
      parentBundle: parentEntry ?? null,
      parentKekState,
      paths: [updatedPath],
      previous: fetched.bundle,
      request,
    });
    bundles.set(containerId, rotated.bundle);
    keks.set(containerId, rotated.kekState);
    paths.set(containerId, [...updatedPath.slice(0, -1), rotated.bundle]);
    carried.push(request);
  }

  return carried;
}

async function postRotationWithCarry(input: {
  readonly buildBase: () => Promise<BuiltRotationWithState>;
  readonly containerId: string;
  readonly path: string;
  readonly signer: TestUser;
}): Promise<ContainerRotationResponse | null> {
  const base = await input.buildBase();
  const initial = await postMutation({
    path: input.path,
    request: base.request,
    token: input.signer.token,
  });
  if (initial.status === 200) {
    const body = await initial.json();
    return isContainerRotationResponse(body) ? body : null;
  }
  if (initial.status !== 409) {
    return null;
  }
  const requiredIds = readRequiredContainerIds(await initial.json());
  if (!requiredIds || requiredIds.length === 0) {
    return null;
  }
  const containerRekeys = await buildCarriedDescendantRekeys({
    requiredContainerIds: requiredIds,
    rotatedBundles: new Map([[input.containerId, base.bundle]]),
    rotatedKeks: new Map([[input.containerId, base.kekState]]),
    ...(base.path
      ? { rotatedPaths: new Map([[input.containerId, base.path]]) }
      : {}),
    signer: input.signer,
  });
  const retried = await postMutation({
    path: input.path,
    request: { ...base.request, containerRekeys },
    token: input.signer.token,
  });
  if (retried.status !== 200) {
    return null;
  }
  const body = await retried.json();
  return isContainerRotationResponse(body) ? body : null;
}

export async function createPureApiChild(
  signer: TestUser,
  parentContainerId: string,
  options?: {
    readonly containerId?: string;
    readonly metadataDocumentId?: string;
  },
): Promise<string> {
  const parent = await fetchContainerProjection(signer, parentContainerId);
  const created = await createChild({
    ...(options?.containerId ? { containerId: options.containerId } : {}),
    ...(options?.metadataDocumentId
      ? { metadataDocumentId: options.metadataDocumentId }
      : {}),
    parent: parent.bundle,
    parentContainerPath: parent.path,
    parentKekState: parent.kekState,
    signer,
  });
  return created.containerId;
}

export async function sharePureApiContainer(input: {
  readonly accessLevel?: "read" | "write" | "admin";
  readonly containerId: string;
  readonly recipient: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationResponse> {
  let fetched = await fetchContainerProjection(input.signer, input.containerId);
  // Repair any stale levels on the path before granting, matching client rules.
  const maxStalePathRepairs = 64;
  let repairs = 0;
  for (let index = 1; index < fetched.containerKeks.length; index += 1) {
    const level = fetched.containerKeks[index];
    const parent = fetched.containerKeks[index - 1];
    if (
      level &&
      parent &&
      level.parentContainerKeyEpochId !== parent.containerKeyEpochId
    ) {
      repairs += 1;
      if (repairs > maxStalePathRepairs) {
        throw new Error(
          `Exceeded ${maxStalePathRepairs} stale-path repairs for ${input.containerId}`,
        );
      }
      await rekeyPureApiContainer(input.signer, level.containerId);
      fetched = await fetchContainerProjection(input.signer, input.containerId);
      index = 0;
    }
  }
  const containerManifestHistory = (
    (fetched.projection.containerKeks.at(-1)?.containerManifestHistory ??
      []) as unknown as readonly AccessManifestBundleWire[]
  ).filter(
    (bundle) =>
      asVerifiedContainerManifest(bundle).state.containerId ===
      input.containerId,
  );
  const request = await buildContainerGrantRequest({
    accessLevel: input.accessLevel ?? "write",
    containerManifestHistory,
    parentKekState: fetched.parentKekState,
    previous: fetched.bundle,
    previousContainerPath: fetched.path,
    previousKekState: fetched.kekState,
    recipient: input.recipient,
    signer: input.signer,
  });
  const response = await postMutation({
    path: `/containers/${input.containerId}/share`,
    request,
    token: input.signer.token,
  });
  if (response.status !== 200) {
    throw new Error(
      `Share failed (${response.status}): ${await response.text()}`,
    );
  }
  const body = await response.json();
  if (!isContainerMutationResponse(body)) {
    throw new Error("Expected ContainerMutationResponse from share");
  }
  return body;
}

export async function rekeyPureApiContainer(
  signer: TestUser,
  containerId: string,
): Promise<ContainerRotationResponse | null> {
  return postRotationWithCarry({
    buildBase: () => buildBareRekeyMutation(signer, containerId),
    containerId,
    path: `/containers/${containerId}/rekey`,
    signer,
  });
}

export async function movePureApiContainer(input: {
  readonly containerId: string;
  readonly destinationParentContainerId: string;
  readonly signer: TestUser;
}): Promise<ContainerRotationResponse | null> {
  return postRotationWithCarry({
    buildBase: async () => {
      const [current, destination] = await Promise.all([
        fetchContainerProjection(input.signer, input.containerId),
        fetchContainerProjection(
          input.signer,
          input.destinationParentContainerId,
        ),
      ]);
      const request = await buildMoveRequest({
        destinationParent: destination.bundle,
        destinationParentKekState: destination.kekState,
        destinationParentPath: destination.path,
        previous: current.bundle,
        previousContainerPath: current.path,
        previousKekState: current.kekState,
        signer: input.signer,
      });
      const rotated = await deriveRotatedContainerState({
        parentBundle: destination.bundle,
        parentKekState: destination.kekState,
        paths: [current.path, destination.path],
        previous: current.bundle,
        request,
      });
      return {
        ...rotated,
        path: [...destination.path, rotated.bundle],
      };
    },
    containerId: input.containerId,
    path: `/containers/${input.containerId}/move`,
    signer: input.signer,
  });
}

export async function revokePureApiContainer(input: {
  readonly containerId: string;
  readonly revokedGrant?: {
    readonly subjectId: string;
    readonly subjectType: ContainerGrantSubjectType;
  };
  readonly revokedUser?: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerRotationResponse | null> {
  return postRotationWithCarry({
    buildBase: async () => {
      const current = await fetchContainerProjection(
        input.signer,
        input.containerId,
      );
      const request = await buildRevokeRequest({
        parentKekState: current.parentKekState,
        previous: current.bundle,
        previousContainerPath: current.path,
        previousKekState: current.kekState,
        ...(input.revokedGrant ? { revokedGrant: input.revokedGrant } : {}),
        ...(input.revokedUser ? { revokedUser: input.revokedUser } : {}),
        signer: input.signer,
      });
      return deriveRotatedContainerState({
        parentBundle: current.path.at(-2) ?? null,
        parentKekState: current.parentKekState,
        paths: [current.path],
        previous: current.bundle,
        request,
      });
    },
    containerId: input.containerId,
    path: `/containers/${input.containerId}/revoke`,
    signer: input.signer,
  });
}
