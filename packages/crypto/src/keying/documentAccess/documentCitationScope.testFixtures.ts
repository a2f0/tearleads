import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedDocumentAccessEvent } from "../access/accessEvent.testFixtures";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import {
  type createVerifiedContainerKekStateFixture,
  deriveRequiredBlobKekTargets,
  deriveRequiredDocumentKekTargets,
} from "../containerKek/containerKek.testFixtures";
import { fixtureContainerKekMaterialId } from "../containerKek/containerKekMaterial.testFixtures";
import { createWriteHeaderFixture } from "../writeHeader/writeHeader.testFixtures";
import { createVerifiedAttachmentBinding } from "./attachmentAccessEvent.testFixtures";
import type { VerifiedDocumentLinkSetManifest } from "./documentAccessTypes";
import { createDocumentLinkSetManifestFixture } from "./documentLinkSetManifest.testFixtures";

type KekState = Awaited<
  ReturnType<typeof createVerifiedContainerKekStateFixture>
>;

/**
 * A write of `document`'s content, or of its attachment's, by the signer of a
 * citation fixture. The document is linked into `container`, which the signer
 * reaches through `writePath`.
 */
export async function citedWriteFixture(input: {
  readonly container: VerifiedContainerAccessManifest;
  readonly document: VerifiedDocumentLinkSetManifest;
  readonly kek: KekState;
  readonly organizationId: string;
  readonly signer: ReturnType<typeof generateSigningSeedAndKeyPair>;
  readonly signerUserId: string;
  readonly writePath: readonly VerifiedContainerAccessManifest[];
}) {
  const { container, document, kek, signer, signerUserId } = input;
  const documentKekTargets = await deriveRequiredDocumentKekTargets({
    documentManifest: document,
    linkedContainerManifests: [container],
    containerKekStates: [kek],
  });
  const binding = await createVerifiedAttachmentBinding({
    bindingId: "binding",
    blobId: "blob",
    documentManifest: document,
    signer,
    signerUserId,
    slotId: "slot",
    writePath: input.writePath,
  });
  const blobKekTargets = await deriveRequiredBlobKekTargets({
    activeBindings: [binding],
    blobId: "blob",
    containerKekStates: [kek],
    documentManifests: [document],
    linkedContainerManifests: [container],
  });
  return {
    /** The header of a write that cites these manifests. */
    headerCiting: (
      objectKind: "blob" | "document",
      dependencyManifestHashes: string[],
    ) =>
      createWriteHeaderFixture({
        dependencyManifestHashes,
        accessManifestHash:
          objectKind === "document"
            ? document.manifestHash
            : blobKekTargets.blobAccessManifestHash,
        objectId: objectKind,
        objectKind,
        organizationId: input.organizationId,
        signing: signer,
        targetHash:
          objectKind === "document"
            ? documentKekTargets.documentKeyTargetHash
            : blobKekTargets.blobKeyTargetHash,
        writerUserId: signerUserId,
      }),
    /** What authorizes that write through `authorizingContainerPaths`. */
    authorizedThrough: (
      objectKind: "blob" | "document",
      authorizingContainerPaths: VerifiedContainerAccessManifest[][],
    ) =>
      objectKind === "document"
        ? {
            documentAuthorization: {
              documentManifest: document,
              documentKekTargets,
              authorizingContainerPaths,
            },
          }
        : {
            blobAuthorization: { blobKekTargets, authorizingContainerPaths },
          },
  };
}

export async function citationScopeFixture() {
  const signer = generateSigningSeedAndKeyPair();
  const signerUserId = "writer";
  const organizationId = "organization";
  const container = async (containerId: string, org = organizationId) =>
    createContainerManifestFixture({
      containerId,
      containerKeyEpochId: await fixtureContainerKekMaterialId(
        containerId,
        containerId,
      ),
      directGrants: [
        { subjectType: "user", subjectId: signerUserId, accessLevel: "write" },
      ],
      organizationId: org,
      signer,
      signerUserId,
    });
  const first = await container("first");
  const second = await container("second");
  const unrelated = await container("unrelated");
  const foreign = await container("foreign", "another-organization");
  const transition = async (
    eventType: "document.link" | "document.unlink",
    target: VerifiedContainerAccessManifest,
    previous: VerifiedDocumentLinkSetManifest | null,
    paths: readonly (readonly VerifiedContainerAccessManifest[])[],
  ) => {
    const linkedContainerIds = previous?.state.linkedContainerIds ?? [];
    const event = await createVerifiedDocumentAccessEvent({
      body: {
        eventType,
        containerId: target.state.containerId,
        containerManifestHash: target.manifestHash,
        blobRewraps: [],
      },
      dependencyManifestHashes: [
        ...new Set([
          target.manifestHash,
          ...paths.flat().map((head) => head.manifestHash),
        ]),
      ],
      objectId: "document",
      organizationId,
      previousManifestHash: previous?.manifestHash ?? null,
      signer,
      signerUserId,
    });
    return createDocumentLinkSetManifestFixture({
      documentId: "document",
      epoch: (previous?.state.epoch ?? 0) + 1,
      event,
      linkedContainerIds:
        eventType === "document.link"
          ? [...linkedContainerIds, target.state.containerId]
          : linkedContainerIds.filter((id) => id !== target.state.containerId),
      organizationId,
      previousManifestHash: previous?.manifestHash ?? null,
    });
  };
  const document = await transition("document.link", first, null, []);
  return {
    signer,
    signerUserId,
    organizationId,
    first,
    second,
    unrelated,
    foreign,
    document,
    transition,
  };
}
