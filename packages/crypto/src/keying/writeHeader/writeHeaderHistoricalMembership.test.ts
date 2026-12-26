import { expect, test } from "bun:test";
import {
  createContainerManifestFixture,
  createPrincipalPolicyFixture,
} from "../containerAccess/containerAccess.testFixtures";
import { createLinkedDocumentFixture } from "../containerKek/containerKekScenario.testFixtures";
import { createSignedAttachmentEvent } from "../documentAccess/attachmentAccessEvent.testFixtures";
import {
  computeDocumentContentKeyTargetHash,
  makeVerifiedDocumentKekTargets,
  verifyAttachmentBindingEvent,
  verifyWriteHeader,
} from "../index";
import {
  createPolicySigner,
  policyMember,
} from "../principalPolicy/principalPolicyTestFixtures";
import type { VerifiedPrincipalPolicy } from "../principalPolicy/principalPolicyTypes";
import { createWriteHeaderFixture } from "./writeHeader.testFixtures";
import { createHistoricalGroupHead } from "./writeHeaderScenario.testFixtures";

test("historical content authority uses the cited group membership, while submissions use current membership", async () => {
  const oldHead = await createHistoricalGroupHead(1);
  const newHead = await createHistoricalGroupHead(2);
  const former = await createPolicySigner("former");
  const later = await createPolicySigner("later");
  const policy = {
    ...createPrincipalPolicyFixture(newHead),
    projection: [policyMember(later)],
    history: [
      {
        state: oldHead,
        grants: [],
        projection: [policyMember(former)],
      },
      {
        state: newHead,
        grants: [],
        projection: [policyMember(later)],
      },
    ],
  } as unknown as VerifiedPrincipalPolicy;
  const container = await createContainerManifestFixture({
    containerId: "container",
    containerKeyEpochId: "key",
    directGrants: [
      { subjectType: "group", subjectId: "group", accessLevel: "write" },
    ],
    referencedPrincipalHeads: [oldHead],
  });
  const organizationId = container.state.organizationId;
  const documentId = "document";
  const documentManifest = await createLinkedDocumentFixture({
    documentId,
    primaryContainer: container,
    organizationId,
    signer: former,
    signerUserId: former.userId,
  });
  const targets = [
    {
      containerId: "container",
      containerManifestHash: container.manifestHash,
      containerKeyEpoch: 1,
      containerKeyEpochId: "key",
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const documentKekTargets = makeVerifiedDocumentKekTargets({
    documentId,
    documentKeyTargetHash: targetHash,
    linkSetManifestHash: documentManifest.manifestHash,
    linkedContainerManifestHashes: [container.manifestHash],
    linkedContainerKeyEpochIds: ["key"],
    targets,
  });
  for (const signer of [former, later]) {
    const writerUserId = signer.userId;
    const header = await createWriteHeaderFixture({
      accessManifestHash: documentManifest.manifestHash,
      dependencyManifestHashes: [container.manifestHash],
      objectId: documentId,
      organizationId,
      signing: signer,
      targetHash,
      writerUserId,
    });
    const input = {
      header,
      writerPublicKey: signer.signingPublicKey,
      documentAuthorization: {
        documentManifest,
        documentKekTargets,
        authorizingContainerPaths: [[container]],
        principalPolicies: [policy],
      },
    };
    const body = {
      eventType: "attachment.bind" as const,
      bindingId: "binding",
      blobId: "blob",
      documentId,
      slotId: "slot",
      expectedBindingId: null,
      documentManifestHash: documentManifest.manifestHash,
    };
    const bindingInput = {
      body,
      event: await createSignedAttachmentEvent({
        body,
        dependencyManifestHashes: [
          documentManifest.manifestHash,
          container.manifestHash,
        ],
        objectId: "blob",
        organizationId,
        signer,
        signerUserId: writerUserId,
      }),
      signerPublicKey: signer.signingPublicKey,
      documentManifest,
      authorizingContainerPaths: [[container]],
      principalPolicies: [policy],
    };
    expect((await verifyAttachmentBindingEvent(bindingInput)).ok).toBe(
      writerUserId === "later",
    );
    expect(
      (
        await verifyAttachmentBindingEvent({
          ...bindingInput,
          authorizationMembership: "referenced",
        })
      ).ok,
    ).toBe(writerUserId === "former");
    expect((await verifyWriteHeader(input)).ok).toBe(writerUserId === "later");
    expect(
      (
        await verifyWriteHeader({
          ...input,
          authorizationMembership: "referenced",
        })
      ).ok,
    ).toBe(writerUserId === "former");
  }
});
