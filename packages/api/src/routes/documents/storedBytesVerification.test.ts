import { expect, test } from "bun:test";
import type {
  AccessEvent,
  ContainerAccessManifestState,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  DocumentLinkSetManifestState,
  KeyingCanonicalJson,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  deriveContainerAccessManifest,
  deriveDocumentLinkSetManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import {
  bindRouteBlob,
  expectDownloadedBlobSha256,
  loadProjectionAndAttachment,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containers/containerMutationRotations";
import {
  createPureApiChild,
  fetchContainerProjection,
  rekeyPureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  linkPureApiDocument,
  syncPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";

const SLOT_ID = "stored-bytes";

/**
 * Hash acknowledgements let the writing client keep its own signed plan, so
 * only another device ever reads the stored bytes back. This commits a
 * container create and rekey, a document create, a link set, a sync update,
 * and an attachment bind through the real routes, then reads every projection
 * back and cryptographically verifies every stored manifest,
 * signature, KEK state, and blob byte digest.
 */
test("a cold device verifies every hash-acknowledged write from its stored bytes", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;

  // 1. Container mutations: child create + rekey.
  const childId = await createPureApiChild(owner, root.kekState.containerId);
  const rekeyed = await rekeyPureApiContainer(owner, childId);
  if (!rekeyed) throw new Error("Expected child rekey");

  // 2. Document create + initial update + link to the rekeyed child.
  const created = await createPureApiDocument({
    containerId: root.kekState.containerId,
    owner,
  });
  const initialSync = await syncPureApiDocument({
    documentId: created.documentId,
    writer: owner,
  });
  expect(initialSync.status).toBe(200);
  await linkPureApiDocument({
    documentId: created.documentId,
    owner,
    targetContainerId: childId,
  });

  // 3. Attachment stage + bind.
  const staged = await stageRouteBlob({
    organizationId,
    owner,
  });
  await bindRouteBlob({
    owner,
    projection: await fetchDocumentProjection(owner, created.documentId),
    slotId: SLOT_ID,
    staged,
  });

  // 4. Read every projection back and cryptographically verify it.
  const { path: childPath, projection: servedChild } =
    await fetchContainerProjection(owner, childId);
  expect(childPath).toHaveLength(2);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    childPath,
  ]);
  let parentKek: VerifiedContainerKekState | null = null;
  for (let index = 0; index < childPath.length; index += 1) {
    const entry = childPath[index];
    const kekWire = servedChild.containerKeks[index];
    if (!entry || !kekWire) throw new Error("Incomplete child path entry");
    const verified = asVerifiedContainerManifest(entry);
    const signed = await verifySignedAccessEvent({
      body: verified.event.body as unknown as KeyingCanonicalJson,
      event: verified.event.event as unknown as AccessEvent,
      signerPublicKey: owner.signing.signingPublicKey,
    });
    expect(signed.ok).toBe(true);
    const derived = await deriveContainerAccessManifest(
      verified.state as unknown as ContainerAccessManifestState,
    );
    expect(await computeAccessManifestHash(derived)).toBe(entry.manifestHash);
    const verifiedKek = await verifyContainerKekState({
      containerManifest: verified,
      keyEpoch: kekWire.keyEpoch as unknown as ContainerKeyEpoch,
      ...(parentKek ? { parentKekState: parentKek } : {}),
      ...(index > 0 && childPath[index - 1]
        ? {
            parentManifestHistory: [
              asVerifiedContainerManifest(
                childPath[index - 1] as AccessManifestBundleWire,
              ),
            ],
          }
        : {}),
      principalPolicies,
      wraps: kekWire.wraps as unknown as ContainerKeyWrap[],
    });
    expect(verifiedKek.ok).toBe(true);
    if (!verifiedKek.ok) throw verifiedKek.error;
    parentKek = verifiedKek.value;
  }

  const { binding, projection: servedDocument } =
    await loadProjectionAndAttachment(owner, created.documentId);
  expect(servedDocument.documentManifestHistory).toHaveLength(1);
  expect(servedDocument.authorizingContainerPaths).toHaveLength(2);
  for (const bundle of [
    servedDocument.documentManifest,
    ...servedDocument.documentManifestHistory,
  ]) {
    const signed = await verifySignedAccessEvent({
      body: bundle.event.body as unknown as KeyingCanonicalJson,
      event: bundle.event.event as unknown as AccessEvent,
      signerPublicKey: owner.signing.signingPublicKey,
    });
    expect(signed.ok).toBe(true);
    const derived = await deriveDocumentLinkSetManifest(
      bundle.state as unknown as DocumentLinkSetManifestState,
    );
    expect(await computeAccessManifestHash(derived)).toBe(bundle.manifestHash);
  }
  expect(
    await computeDocumentContentKeyTargetHash(
      servedDocument.contentKeyBundle.targets.map((target) => ({
        containerId: target.containerId,
        containerKeyEpoch: target.containerKeyEpoch,
        containerKeyEpochId: target.containerKeyEpochId,
        containerManifestHash: target.containerManifestHash,
      })),
    ),
  ).toBe(servedDocument.contentKeyBundle.targetHash);

  expect(binding.slotId).toBe(SLOT_ID);
  expect(binding.blobId).toBe(staged.blobId);
  await expectDownloadedBlobSha256(owner, staged);
}, 120_000);
