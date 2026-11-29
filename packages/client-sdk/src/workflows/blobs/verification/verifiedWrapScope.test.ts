import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import {
  createFixtureBinding,
  createUploadedAttachmentFixture,
} from "../../../../test/helpers/workflows/blobHydration";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import { assertBlobWrapScopeVerified } from "./verifiedWrapScope";

// A projection that has not served the wrap-cited container manifest is
// retryable proof material, not integrity evidence: the proof reader refreshes
// the projection and retries instead of hiding the attachment.
test("a wrap citing a manifest the projection lacks is an unavailable dependency", async () => {
  const fixture = await createUploadedAttachmentFixture();
  try {
    expect(() =>
      assertBlobWrapScopeVerified({
        authorization: {
          containerPathByManifestHash: new Map(),
          documentManifestByHash: new Map(),
          principalPolicies: [],
        },
        binding: createFixtureBinding(fixture),
        documentId: fixture.writerProjection.documentId,
      }),
    ).toThrow(ProjectionDependencyUnavailableError);
  } finally {
    fixture.close();
  }
});

test("inaccessible linked sibling container wrap after independent recite passes alongside a verified accessible target", async () => {
  const fixture = await createUploadedAttachmentFixture();
  try {
    let authorization: DocumentWriterProjectionAuthorization | undefined;
    await assertDocumentWriterProjectionConsistent(fixture.writerProjection, {
      allowStaleContentKeyBundle: true,
      execSql: fixture.execSql,
      onVerifiedAuthorization: (verified) => {
        authorization = verified;
      },
      resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    });
    if (!authorization) throw new Error("Expected verified authorization");

    const baseBinding = createFixtureBinding(fixture);
    const accessibleTarget = baseBinding.contentKeyBundle.targets[0];
    if (!accessibleTarget) throw new Error("Expected accessible target");
    const siblingContainerId = crypto.randomUUID();
    const siblingRecitedManifestHash = "b".repeat(64);
    const siblingKeyEpochId = crypto.randomUUID();

    // Simulate verified document manifest linking [accessible, siblingContainerId]
    // while this reader only holds access to `accessibleTarget.containerId` and
    // siblingContainerId recited to siblingRecitedManifestHash (absent from containerPathByManifestHash).
    const docManifestHash =
      fixture.writerProjection.documentManifest.manifestHash;
    const verifiedDocManifest =
      authorization.documentManifestByHash.get(docManifestHash);
    if (!verifiedDocManifest) throw new Error("Expected document manifest");
    const linkedDocManifest = {
      ...verifiedDocManifest,
      state: {
        ...verifiedDocManifest.state,
        linkedContainerIds: [
          ...verifiedDocManifest.state.linkedContainerIds,
          siblingContainerId,
        ].sort(),
      },
    };
    const multiContainerAuth: DocumentWriterProjectionAuthorization = {
      ...authorization,
      documentManifestByHash: new Map([
        ...authorization.documentManifestByHash,
        [docManifestHash, linkedDocManifest],
      ]),
    };
    const multiContainerProjection = {
      ...fixture.writerProjection,
      documentKekTargets: {
        ...fixture.writerProjection.documentKekTargets,
        targets: [
          ...fixture.writerProjection.documentKekTargets.targets,
          {
            containerId: siblingContainerId,
            containerKeyEpoch: 1,
            containerKeyEpochId: siblingKeyEpochId,
            containerManifestHash: siblingRecitedManifestHash,
          },
        ],
      },
    };
    const multiContainerBinding = {
      ...baseBinding,
      contentKeyBundle: {
        ...baseBinding.contentKeyBundle,
        targets: [
          accessibleTarget,
          {
            ...accessibleTarget,
            containerId: siblingContainerId,
            containerKeyEpoch: 1,
            containerKeyEpochId: siblingKeyEpochId,
            containerManifestHash: siblingRecitedManifestHash,
          },
        ],
      },
    };

    // Passes: accessibleTarget is strictly verified, and inaccessible sibling matches
    // verified linkedContainerIds + documentKekTargets.
    expect(() =>
      assertBlobWrapScopeVerified({
        authorization: multiContainerAuth,
        binding: multiContainerBinding,
        documentId: fixture.writerProjection.documentId,
        writerProjection: multiContainerProjection,
      }),
    ).not.toThrow();

    // Still fails closed if a wrap names an unlinked container outside verified linkedContainerIds.
    const unlinkedBinding = {
      ...baseBinding,
      contentKeyBundle: {
        ...baseBinding.contentKeyBundle,
        targets: [
          accessibleTarget,
          {
            ...accessibleTarget,
            containerId: crypto.randomUUID(),
            containerManifestHash: "c".repeat(64),
          },
        ],
      },
    };
    expect(() =>
      assertBlobWrapScopeVerified({
        authorization: multiContainerAuth,
        binding: unlinkedBinding,
        documentId: fixture.writerProjection.documentId,
        writerProjection: multiContainerProjection,
      }),
    ).toThrow(KeyingVerificationError);

    // Still requires projection refresh if an ACCESSIBLE container's manifest is missing.
    const staleAccessibleBinding = {
      ...baseBinding,
      contentKeyBundle: {
        ...baseBinding.contentKeyBundle,
        targets: [
          {
            ...accessibleTarget,
            containerManifestHash: "d".repeat(64),
          },
        ],
      },
    };
    expect(() =>
      assertBlobWrapScopeVerified({
        authorization: multiContainerAuth,
        binding: staleAccessibleBinding,
        documentId: fixture.writerProjection.documentId,
        writerProjection: multiContainerProjection,
      }),
    ).toThrow(ProjectionDependencyUnavailableError);
  } finally {
    fixture.close();
  }
});
