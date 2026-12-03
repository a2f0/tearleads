import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type { AccessEventType, VerifiedAccessEvent } from "@tearleads/crypto";
import {
  readKeyingCanonicalJson,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import { readProjectionAccessEvent } from "../../../../keyingProjectionRecords";
import { uniqueSortedStrings } from "../../../../utils/array";
import { loadArtifactSignerPublicKey } from "../../../signerPublicKey";
import { ContainerMutationError, mutationShapeError } from "../errors";
import type { MutateContainerInput } from "../types";

export async function verifyMutationEvent(
  executor: DatabaseTransaction,
  input: Omit<MutateContainerInput, "request"> & {
    readonly request: Pick<ContainerMutationRequest, "body" | "event">;
  },
): Promise<VerifiedAccessEvent> {
  const event = readProjectionAccessEvent(
    input.request.event,
    "Container mutation event",
    mutationShapeError,
  );

  // The session must be the signer's. Which of the user's keys signed is
  // settled below, where the key is resolved and the signature verified.
  if (event.signerUserId !== input.userId) {
    throw new ContainerMutationError("Forbidden", 403);
  }

  if (event.eventType !== input.expectedEventType) {
    throw new ContainerMutationError("Unexpected container event type", 400);
  }

  if (
    input.expectedContainerId !== undefined &&
    event.objectId !== input.expectedContainerId
  ) {
    throw new ContainerMutationError("Container id mismatch", 400);
  }

  const verifiedEvent = await verifySignedAccessEvent({
    body: readKeyingCanonicalJson(
      input.request.body,
      "Container mutation event body",
    ),
    event,
    signerPublicKey: await loadArtifactSignerPublicKey(executor, {
      artifact: { deviceName: event.signerDeviceId },
      fingerprint: event.signerKeyFingerprint,
      userId: input.userId,
      error: (message, status) => new ContainerMutationError(message, status),
    }),
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  return verifiedEvent.value;
}

function appendPathManifestHashes(
  hashes: string[],
  path: readonly { readonly manifestHash: string }[] | undefined,
): void {
  if (!path) {
    return;
  }

  for (const manifest of path) {
    hashes.push(manifest.manifestHash);
  }
}

type ContainerDependencyRequest = Pick<
  ContainerMutationRequest,
  | "parentContainerPathRefs"
  | "previousManifestRef"
  | "previousContainerPathRefs"
  | "destinationParentContainerPathRefs"
>;

function expectedAccessEventDependencyHashes(
  request: ContainerDependencyRequest,
  eventType: AccessEventType,
): string[] {
  const hashes: string[] = [];

  if (eventType === "container.create") {
    appendPathManifestHashes(hashes, request.parentContainerPathRefs);
  } else {
    if (request.previousManifestRef) {
      hashes.push(request.previousManifestRef.manifestHash);
    }
    appendPathManifestHashes(hashes, request.previousContainerPathRefs);

    if (eventType === "container.move") {
      appendPathManifestHashes(
        hashes,
        request.destinationParentContainerPathRefs,
      );
    }
  }

  return uniqueSortedStrings(hashes);
}

export function assertAccessEventDependenciesMatchRequest(
  request: ContainerDependencyRequest,
  event: VerifiedAccessEvent,
): void {
  const expected = expectedAccessEventDependencyHashes(
    request,
    event.event.eventType,
  );
  const actual = [...event.event.dependencyManifestHashes].sort();

  if (
    expected.length !== actual.length ||
    expected.some((dependencyHash, index) => dependencyHash !== actual[index])
  ) {
    throw new ContainerMutationError(
      "Access event dependency hashes do not match supplied manifests",
      409,
    );
  }
}
