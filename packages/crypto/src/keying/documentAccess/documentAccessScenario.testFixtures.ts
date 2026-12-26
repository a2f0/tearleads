import type { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedDocumentAccessEvent } from "../access/accessEvent.testFixtures";
import type {
  DocumentAccessEventBody,
  VerifiedContainerAccessManifest,
  VerifiedDocumentLinkSetManifest,
} from "../index";
import { verifyDocumentLinkSetManifest } from "../index";
import { createDocumentLinkSetManifestFixture } from "./documentLinkSetManifest.testFixtures";

type SigningFixture = ReturnType<typeof generateSigningSeedAndKeyPair>;

export async function buildDocumentLinkTransition(input: {
  readonly documentId: string;
  readonly eventType?: "document.link" | "document.unlink";
  readonly targetContainer: VerifiedContainerAccessManifest;
  readonly linkedContainerIds: readonly string[];
  readonly dependencyContainers?: readonly VerifiedContainerAccessManifest[];
  readonly previousManifest?: VerifiedDocumentLinkSetManifest;
  readonly epoch?: number;
  readonly signer: SigningFixture;
  readonly signerUserId: string;
}) {
  const body: DocumentAccessEventBody = {
    blobRewraps: [],
    eventType: input.eventType ?? "document.link",
    containerId: input.targetContainer.state.containerId,
    containerManifestHash: input.targetContainer.manifestHash,
  };
  const dependencies = input.dependencyContainers ?? [input.targetContainer];
  const event = await createVerifiedDocumentAccessEvent({
    body,
    dependencyManifestHashes: dependencies.map((item) => item.manifestHash),
    objectId: input.documentId,
    organizationId: input.targetContainer.state.organizationId,
    previousManifestHash: input.previousManifest?.manifestHash ?? null,
    signer: input.signer,
    signerUserId: input.signerUserId,
  });
  const manifest = await createDocumentLinkSetManifestFixture({
    documentId: input.documentId,
    event,
    linkedContainerIds: input.linkedContainerIds,
    organizationId: input.targetContainer.state.organizationId,
    previousManifestHash: input.previousManifest?.manifestHash ?? null,
    ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
  });
  return { body, event, manifest };
}

export async function verifyDocumentLinkTransition(
  input: Parameters<typeof buildDocumentLinkTransition>[0] & {
    readonly authorizingContainerPaths?: readonly VerifiedContainerAccessManifest[][];
    readonly targetContainerPath?: readonly VerifiedContainerAccessManifest[];
  },
) {
  const built = await buildDocumentLinkTransition(input);
  const result = await verifyDocumentLinkSetManifest({
    manifest: built.manifest.manifest,
    expectedManifestHash: built.manifest.manifestHash,
    event: built.event,
    targetContainerPath: input.targetContainerPath ?? [input.targetContainer],
    ...(input.previousManifest !== undefined
      ? { previousManifest: input.previousManifest }
      : {}),
    ...(input.authorizingContainerPaths !== undefined
      ? { authorizingContainerPaths: input.authorizingContainerPaths }
      : {}),
  });
  return { ...built, result };
}
