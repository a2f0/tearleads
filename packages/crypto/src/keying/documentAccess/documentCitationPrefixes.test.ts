import { expect, test } from "bun:test";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
  createVerifiedContainerKekStateFixture,
} from "../containerKek/containerKek.testFixtures";
import { fixtureContainerKekMaterialId } from "../containerKek/containerKekMaterial.testFixtures";
import {
  verifyAttachmentBindingEvent,
  verifyAttachmentDetachEvent,
  verifyContainerKekState,
  verifyWriteHeader,
} from "../index";
import { createSignedAttachmentEvent } from "./attachmentAccessEvent.testFixtures";
import {
  citationScopeFixture,
  citedWriteFixture,
} from "./documentCitationScope.testFixtures";

async function prefixFixture() {
  const fixture = await citationScopeFixture();
  const { first, signer, signerUserId, organizationId } = fixture;
  const child = await createContainerManifestFixture({
    containerId: "child",
    parentContainerId: first.state.containerId,
    parentManifestHash: first.manifestHash,
    directGrants: [],
    containerKeyEpochId: await fixtureContainerKekMaterialId("child", "child"),
    organizationId,
    signer,
    signerUserId,
  });
  const paths = [[first], [first, child]];
  const document = await fixture.transition(
    "document.link",
    child,
    null,
    paths,
  );
  const parentKek = await createVerifiedContainerKekStateFixture({
    manifest: first,
    recipientUserId: signerUserId,
  });
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest: child,
    parentContainerKeyEpochId: parentKek.containerKeyEpochId,
  });
  const verifiedKek = await verifyContainerKekState({
    containerManifest: child,
    keyEpoch,
    parentKekState: parentKek,
    parentManifestHistory: [first],
    wraps: [
      await createContainerKeyWrap({
        containerKeyEpochId: keyEpoch.id,
        recipientKind: "container",
        recipientId: parentKek.containerId,
        recipientKeyEpochId: parentKek.containerKeyEpochId,
        recipientKeyFingerprint: parentKek.keyEpochHash,
        wrapManifestHash: child.manifestHash,
      }),
    ],
  });
  if (!verifiedKek.ok) throw verifiedKek.error;
  const write = await citedWriteFixture({
    container: child,
    document,
    kek: verifiedKek.value,
    organizationId,
    signer,
    signerUserId,
    writePath: [first, child],
  });
  return { ...fixture, child, paths, document, write };
}

test.each(["document", "blob"] as const)(
  "historical %s content accepts reconstructed ancestor prefixes",
  async (objectKind) => {
    const f = await prefixFixture();
    const header = await f.write.headerCiting(objectKind, [
      f.first.manifestHash,
      f.child.manifestHash,
    ]);
    for (const authorizationMembership of ["current", "referenced"] as const) {
      const result = await verifyWriteHeader({
        authorizationMembership,
        header,
        writerPublicKey: f.signer.signingPublicKey,
        ...f.write.authorizedThrough(objectKind, f.paths),
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  },
);

test.each(["attachment.bind", "attachment.detach"] as const)(
  "%s accepts reconstructed ancestor prefixes",
  async (eventType) => {
    const f = await prefixFixture();
    const body = {
      bindingId: "binding",
      blobId: "blob",
      documentId: "document",
      documentManifestHash: f.document.manifestHash,
      slotId: "slot",
      ...(eventType === "attachment.bind"
        ? { eventType, expectedBindingId: null }
        : { eventType }),
    };
    const event = await createSignedAttachmentEvent({
      body,
      dependencyManifestHashes: [
        f.document.manifestHash,
        f.first.manifestHash,
        f.child.manifestHash,
      ],
      objectId: "blob",
      organizationId: f.organizationId,
      signer: f.signer,
      signerUserId: f.signerUserId,
    });
    const verify =
      eventType === "attachment.bind"
        ? verifyAttachmentBindingEvent
        : verifyAttachmentDetachEvent;
    for (const authorizationMembership of ["current", "referenced"] as const) {
      const result = await verify({
        authorizationMembership,
        body,
        event,
        signerPublicKey: f.signer.signingPublicKey,
        documentManifest: f.document,
        authorizingContainerPaths: f.paths,
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  },
);
