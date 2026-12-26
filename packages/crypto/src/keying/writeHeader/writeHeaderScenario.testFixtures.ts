import { spyOn } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import type { SigningFixture } from "../containerAccess/containerAccessScenario.testFixtures";
import {
  grant,
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  createVerifiedContainerKekStateFixture,
  deriveRequiredBlobKekTargets,
  deriveRequiredDocumentKekTargets,
} from "../containerKek/containerKek.testFixtures";
import {
  createKeyedContainerFixture,
  createLinkedDocumentFixture,
} from "../containerKek/containerKekScenario.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { createVerifiedAttachmentBinding } from "../documentAccess/attachmentAccessEvent.testFixtures";
import {
  DOCUMENT,
  FIRST,
  type Scene,
} from "../documentAccess/documentAccessVectors.testFixtures";
import type {
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
  VerifiedContainerAccessManifest,
  VerifiedDocumentKekTargets,
  WriteHeader,
} from "../index";
import { CONTENT_RECORD_ENCRYPTION_SUITE, verifyWriteHeader } from "../index";
import { createWriteHeaderFixture } from "./writeHeader.testFixtures";

export interface WriteHeaderContainerSpec {
  readonly containerId: string;
  readonly keyMaterialLabel: string;
  readonly directGrants: readonly ContainerDirectGrant[];
}

interface HeaderSignerOverrides {
  readonly contentRecordId?: string;
  readonly signing?: SigningFixture;
  readonly targetHash?: string;
  readonly writerUserId?: string;
}

function makeScenarioHeaderSigner(defaults: {
  readonly dependencyManifestHashes: readonly string[];
  readonly accessManifestHash: string;
  readonly objectId: string;
  readonly objectKind?: "blob" | "document";
  readonly organizationId: string;
  readonly signing: SigningFixture;
  readonly targetHash: string;
  readonly writerUserId: string;
}) {
  return (overrides?: HeaderSignerOverrides) =>
    createWriteHeaderFixture({
      dependencyManifestHashes: defaults.dependencyManifestHashes,
      accessManifestHash: defaults.accessManifestHash,
      objectId: defaults.objectId,
      ...(defaults.objectKind !== undefined
        ? { objectKind: defaults.objectKind }
        : {}),
      organizationId: defaults.organizationId,
      signing: overrides?.signing ?? defaults.signing,
      targetHash: overrides?.targetHash ?? defaults.targetHash,
      writerUserId: overrides?.writerUserId ?? defaults.writerUserId,
      ...(overrides?.contentRecordId !== undefined
        ? { contentRecordId: overrides.contentRecordId }
        : {}),
    });
}

export async function createDocumentWriteScenario(input: {
  readonly organizationId: string;
  readonly documentId: string;
  readonly containers: readonly WriteHeaderContainerSpec[];
  readonly writerUserId: string;
  readonly writerSigning: SigningFixture;
  readonly recipientUserIds?: readonly string[];
}) {
  const containers = await Promise.all(
    input.containers.map((spec) =>
      createKeyedContainerFixture({
        containerId: spec.containerId,
        keyMaterialLabel: spec.keyMaterialLabel,
        directGrants: spec.directGrants,
        organizationId: input.organizationId,
      }),
    ),
  );
  const primaryContainer = containers[0];
  if (!primaryContainer) {
    throw new Error("Expected at least one container in write header scenario");
  }
  const documentManifest = await createLinkedDocumentFixture({
    documentId: input.documentId,
    primaryContainer,
    linkedContainerIds: containers.map((entry) => entry.state.containerId),
    organizationId: input.organizationId,
    signer: input.writerSigning,
    signerUserId: input.writerUserId,
  });
  const containerKekStates = await Promise.all(
    containers.map((manifest) =>
      createVerifiedContainerKekStateFixture({
        manifest,
        recipientUserId: input.writerUserId,
        ...(input.recipientUserIds !== undefined
          ? { recipientUserIds: input.recipientUserIds }
          : {}),
      }),
    ),
  );
  const documentKekTargets = await deriveRequiredDocumentKekTargets({
    containerKekStates,
    documentManifest,
    linkedContainerManifests: containers,
  });

  const signHeader = makeScenarioHeaderSigner({
    dependencyManifestHashes: [primaryContainer.manifestHash],
    accessManifestHash: documentManifest.manifestHash,
    objectId: input.documentId,
    organizationId: input.organizationId,
    signing: input.writerSigning,
    targetHash: documentKekTargets.documentKeyTargetHash,
    writerUserId: input.writerUserId,
  });

  const verifyHeader = (args: {
    readonly header: WriteHeader;
    readonly writerPublicKey?: Uint8Array;
    readonly authorizingContainerPaths?: readonly (readonly VerifiedContainerAccessManifest[])[];
    readonly documentKekTargets?: VerifiedDocumentKekTargets;
  }) =>
    verifyWriteHeader({
      documentAuthorization: {
        authorizingContainerPaths: args.authorizingContainerPaths ?? [
          [primaryContainer],
        ],
        documentKekTargets: args.documentKekTargets ?? documentKekTargets,
        documentManifest,
      },
      header: args.header,
      writerPublicKey:
        args.writerPublicKey ?? input.writerSigning.signingPublicKey,
    });

  return {
    containers,
    primaryContainer,
    documentManifest,
    containerKekStates,
    documentKekTargets,
    signHeader,
    verifyHeader,
  };
}

export async function createBlobWriteScenario(input: {
  readonly organizationId: string;
  readonly blobId: string;
  readonly documentId: string;
  readonly binding: { readonly bindingId: string; readonly slotId: string };
  readonly container: WriteHeaderContainerSpec;
  readonly recipientUserIds: readonly string[];
  readonly writerUserId: string;
  readonly writerSigning: SigningFixture;
}) {
  const container = await createKeyedContainerFixture({
    containerId: input.container.containerId,
    keyMaterialLabel: input.container.keyMaterialLabel,
    directGrants: input.container.directGrants,
    organizationId: input.organizationId,
  });
  const documentManifest = await createLinkedDocumentFixture({
    documentId: input.documentId,
    primaryContainer: container,
    organizationId: input.organizationId,
    signer: input.writerSigning,
    signerUserId: input.writerUserId,
  });
  const binding = await createVerifiedAttachmentBinding({
    bindingId: input.binding.bindingId,
    blobId: input.blobId,
    documentManifest,
    signer: input.writerSigning,
    signerUserId: input.writerUserId,
    slotId: input.binding.slotId,
    writePath: [container],
  });
  const containerKekState = await createVerifiedContainerKekStateFixture({
    manifest: container,
    recipientUserId: input.writerUserId,
    recipientUserIds: input.recipientUserIds,
  });
  const blobKekTargets = await deriveRequiredBlobKekTargets({
    activeBindings: [binding],
    blobId: input.blobId,
    containerKekStates: [containerKekState],
    documentManifests: [documentManifest],
    linkedContainerManifests: [container],
  });

  const signBlobHeader = makeScenarioHeaderSigner({
    dependencyManifestHashes: [container.manifestHash],
    accessManifestHash: blobKekTargets.blobAccessManifestHash,
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: input.organizationId,
    signing: input.writerSigning,
    targetHash: blobKekTargets.blobKeyTargetHash,
    writerUserId: input.writerUserId,
  });

  const verifyBlobHeader = (
    header: WriteHeader,
    writerPublicKey: Uint8Array = input.writerSigning.signingPublicKey,
  ) =>
    verifyWriteHeader({
      blobAuthorization: {
        authorizingContainerPaths: [[container]],
        blobKekTargets,
      },
      header,
      writerPublicKey,
    });

  return {
    container,
    documentManifest,
    binding,
    containerKekState,
    blobKekTargets,
    signBlobHeader,
    verifyBlobHeader,
  };
}

export interface CrossingContainerNode {
  readonly state: Scene & { readonly containerId: string };
  readonly manifestHash: string;
}

export function buildAuthorizedContainerChains(
  chainCount: number,
  chainDepth: number,
): CrossingContainerNode[][] {
  const result: CrossingContainerNode[][] = [];
  for (let chain = 0; chain < chainCount; chain += 1) {
    const nodes: CrossingContainerNode[] = [];
    for (let level = 0; level < chainDepth; level += 1) {
      const prev = level > 0 ? nodes[level - 1] : undefined;
      nodes.push({
        state: {
          ...FIRST.state,
          containerId: `chain-${chain}-level-${level}`,
          parentContainerId: prev ? prev.state.containerId : null,
          parentManifestHash: prev ? prev.manifestHash : null,
          directGrants: level === 0 ? [grant("user", "alice")] : [],
        },
        manifestHash: (chain * chainDepth + level + 1)
          .toString(16)
          .padStart(64, "0"),
      });
    }
    result.push(nodes);
  }
  return result;
}

/** Records RPC method names crossing into `@tearleads/core` while stubbing ML-DSA-87 verification. */
export async function recordWriteHeaderCoreMethods(
  run: () => Promise<void>,
): Promise<string[]> {
  const seenMethods: string[] = [];
  const decoder = new TextDecoder();
  const baseDispatch = defaultCoreTransport.dispatch.bind(defaultCoreTransport);
  const transportSpy = spyOn(
    defaultCoreTransport,
    "dispatch",
  ).mockImplementation((frame) => {
    const length = frame[1] ?? 0;
    const rpcPath = decoder.decode(frame.subarray(2, 2 + length));
    seenMethods.push(rpcPath.split("/")[1] ?? "");
    return baseDispatch(frame);
  });
  const verifySpy = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(
    () => ({
      $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
      valid: true,
    }),
  );
  try {
    await run();
    return seenMethods;
  } finally {
    transportSpy.mockRestore();
    verifySpy.mockRestore();
  }
}

export async function createVectorWriteHeaderFields(input: {
  readonly dependencyManifestHashes: readonly string[];
  readonly accessManifestHash: string;
  readonly targetHash: string;
  readonly writerPublicKey: Uint8Array;
  readonly overrides?: Scene;
}): Promise<Scene> {
  return {
    version: 1,
    dependencyManifestHashes: input.dependencyManifestHashes,
    organizationId: ORGANIZATION,
    objectKind: "document",
    objectId: DOCUMENT,
    accessManifestHash: input.accessManifestHash,
    contentKeyEpoch: 1,
    targetHash: input.targetHash,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: "11111111-1111-4111-8111-111111111111",
    metadataHash: hash("e1"),
    ciphertextHash: hash("e2"),
    writerUserId: "alice",
    writerDeviceId: "device-1",
    writerKeyFingerprint: await toFingerprint(input.writerPublicKey),
    signedAt: "2026-04-25T12:00:00.000Z",
    ...input.overrides,
  };
}

export function defaultVectorNonceDomain(
  overrides: {
    readonly contentKeyEpoch?: number;
    readonly contentRecordId?: string;
    readonly objectId?: string;
    readonly organizationId?: string;
  } = {},
) {
  return {
    version: 1 as const,
    organizationId: overrides.organizationId ?? ORGANIZATION,
    objectKind: "document" as const,
    objectId: overrides.objectId ?? DOCUMENT,
    contentKeyEpoch: overrides.contentKeyEpoch ?? 1,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId:
      overrides.contentRecordId ?? "11111111-1111-4111-8111-111111111111",
  };
}

export async function createHistoricalGroupHead(
  version: number,
): Promise<ContainerGrantPrincipalHead> {
  return {
    principalType: "group",
    principalId: "group",
    version,
    keyEpoch: version,
    stateHash: await fixtureHash(`group-${version}`),
    keyFingerprint: await fixtureHash(`key-${version}`),
  };
}
