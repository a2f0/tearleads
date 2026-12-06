import { wrapContentKeyToContainerPublicKey } from "@tearleads/crypto";
import type { DocumentContentKeyTargetEnvelope } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "@tearleads/validators/util";
import {
  assertContainerKekPathCurrent,
  assertContainerKeyPublicKeyMatchesSecret,
  assertDocumentKekPathsCurrent,
} from "../../../data/documents/shared/containerKek";
import {
  currentDocumentTargets,
  deriveDocumentTargetFromProjection,
  deriveDocumentTargetWithPublicKeyFromProjection,
  readLinkedContainerIdsFromDocumentManifest,
  type VerifiedDocumentWrapTarget,
  verifiedDocumentWrapTargets,
} from "../../../data/documents/shared/projection";
import {
  sortDocumentTargets,
  targetKey,
  uniqueSortedStrings,
} from "../../../data/documents/shared/readers";
import type {
  DocumentLinkSetMutationOperation,
  DocumentLinkSetTargetState,
} from "../../../data/documents/shared/types";

export function deriveDocumentLinkSetTargetState(input: {
  operation: DocumentLinkSetMutationOperation;
  targetContainerProjection: ContainerWriterProjectionResponse;
  writerProjection: DocumentWriterProjectionResponse;
}): DocumentLinkSetTargetState {
  const currentTargets = currentDocumentTargets(input.writerProjection, {
    allowStaleContentKeyBundle: true,
  });
  const currentLinkedContainerIds = readLinkedContainerIdsFromDocumentManifest(
    input.writerProjection,
  );
  const target = deriveDocumentTargetFromProjection(
    input.targetContainerProjection,
  );
  const currentTarget = currentTargets.find(
    (candidate) => candidate.containerId === target.containerId,
  );

  if (input.operation === "link") {
    if (currentTarget) {
      throw new Error("Document link target is already linked");
    }
    assertDocumentLinkTargetCapacity(currentTargets.length);
    assertDocumentLinkAuthorizationPathCapacity(
      input.writerProjection.authorizingContainerPaths.map(
        (projection) => projection.path.length,
      ),
      input.targetContainerProjection.path.length,
    );

    return {
      currentTargets,
      linkedContainerIds: uniqueSortedStrings([
        ...currentLinkedContainerIds,
        target.containerId,
      ]),
      target,
      targets: sortDocumentTargets([...currentTargets, target]),
    };
  }

  if (!currentTarget) {
    throw new Error("Document unlink target is not linked");
  }
  if (targetKey(currentTarget) !== targetKey(target)) {
    throw new Error("Document unlink target projection is stale");
  }

  const linkedContainerIds = currentLinkedContainerIds.filter(
    (containerId) => containerId !== target.containerId,
  );
  if (linkedContainerIds.length === 0) {
    throw new Error("Document unlink must leave a linked container");
  }

  return {
    currentTargets,
    linkedContainerIds,
    target,
    targets: currentTargets.filter(
      (candidate) => candidate.containerId !== target.containerId,
    ),
  };
}

export function assertDocumentLinkTargetCapacity(
  currentTargetCount: number,
): void {
  if (currentTargetCount >= MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS) {
    throw new RangeError(
      `A document cannot be linked to more than ${MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS} containers`,
    );
  }
}

export function assertDocumentLinkAuthorizationPathCapacity(
  currentPathLengths: readonly number[],
  targetPathLength: number,
): void {
  const totalReferences = currentPathLengths.reduce(
    (total, length) => total + length,
    targetPathLength,
  );
  if (totalReferences > MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS) {
    throw new RangeError(
      `Document links cannot require more than ${MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS} authorization references`,
    );
  }
}

async function wrapDocumentContentKeyForTargets(input: {
  contentKey: Uint8Array;
  contentKeyEpoch: number;
  documentId: string;
  knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  targets: readonly VerifiedDocumentWrapTarget[];
}): Promise<DocumentContentKeyTargetEnvelope[]> {
  return Promise.all(
    sortDocumentTargets(input.targets).map(async (target) => {
      await assertContainerKeyPublicKeyMatchesSecret({
        containerId: target.containerId,
        containerKeyPublicKey: target.containerKeyPublicKey,
        keyMaterial: input.knownContainerKeks?.get(target.containerKeyEpochId),
      });
      const wrapped = await wrapContentKeyToContainerPublicKey({
        binding: {
          kind: "Document",
          objectId: input.documentId,
          contentKeyEpoch: input.contentKeyEpoch,
          containerId: target.containerId,
          containerKeyEpochId: target.containerKeyEpochId,
        },
        containerKeyPublicKey: target.containerKeyPublicKey,
        contentKey: input.contentKey,
      });
      return {
        containerId: target.containerId,
        containerManifestHash: target.containerManifestHash,
        containerKeyEpochId: target.containerKeyEpochId,
        containerKeyEpoch: target.containerKeyEpoch,
        ...wrapped,
      };
    }),
  );
}

export async function buildLinkSetTargetEnvelopes(
  input: {
    operation: DocumentLinkSetMutationOperation;
    targetContainerProjection: ContainerWriterProjectionResponse;
    writerProjection: DocumentWriterProjectionResponse;
  },
  wrap: {
    contentKey: Uint8Array;
    contentKeyEpoch: number;
    contentKeyRotated: boolean;
    knownContainerKeks: ReadonlyMap<string, Uint8Array>;
    targetState: DocumentLinkSetTargetState;
  },
): Promise<DocumentContentKeyTargetEnvelope[]> {
  const sealing = {
    contentKey: wrap.contentKey,
    contentKeyEpoch: wrap.contentKeyEpoch,
    documentId: input.writerProjection.documentId,
    knownContainerKeks: wrap.knownContainerKeks,
  };
  if (input.operation === "link" && !wrap.contentKeyRotated) {
    return [
      ...input.writerProjection.contentKeyBundle.targets,
      ...(await wrapDocumentContentKeyForTargets({
        ...sealing,
        targets: [
          deriveDocumentTargetWithPublicKeyFromProjection(
            input.targetContainerProjection,
          ),
        ],
      })),
    ];
  }
  const linkedTargets =
    input.operation === "link"
      ? [
          ...verifiedDocumentWrapTargets({
            linkedContainerIds: readLinkedContainerIdsFromDocumentManifest(
              input.writerProjection,
            ),
            serverTargets: wrap.targetState.currentTargets,
            writerProjection: input.writerProjection,
          }),
          deriveDocumentTargetWithPublicKeyFromProjection(
            input.targetContainerProjection,
          ),
        ]
      : verifiedDocumentWrapTargets({
          linkedContainerIds: wrap.targetState.linkedContainerIds,
          serverTargets: wrap.targetState.targets,
          writerProjection: input.writerProjection,
        });
  return wrapDocumentContentKeyForTargets({
    ...sealing,
    // The rotated key is wrapped only to verified current heads of the
    // resulting linked containers, never to stale or unverified server epochs.
    targets: linkedTargets,
  });
}

export function assertLinkSetWriteKeksCurrent(
  input: {
    operation: DocumentLinkSetMutationOperation;
    targetContainerProjection: ContainerWriterProjectionResponse;
    writerProjection: DocumentWriterProjectionResponse;
  },
  linkedContainerIds: readonly string[],
): void {
  // Unlink can escape a stale branch; only recipients of the successor key must be current.
  assertDocumentKekPathsCurrent(
    input.writerProjection,
    new Set(linkedContainerIds),
  );
  if (input.operation === "link") {
    assertContainerKekPathCurrent(
      input.targetContainerProjection.containerKeks,
    );
  }
}
