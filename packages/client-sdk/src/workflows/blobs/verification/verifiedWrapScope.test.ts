import { expect, test } from "bun:test";
import {
  makeVerifiedBlobKekTargets,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";
import {
  createFixtureBinding,
  createUploadedAttachmentFixture,
} from "../../../../test/helpers/workflows/blobHydration";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import { createAttachmentProofReader } from "./attachmentDecryptor";
import { assertBlobWrapScopeVerified } from "./verifiedWrapScope";

// A projection that has not served the wrap-cited container manifest is
// retryable proof material, not integrity evidence: the proof reader refreshes
// the projection and retries instead of hiding the attachment.
test("a wrap citing a manifest the projection lacks is an unavailable dependency", async () => {
  const fixture = await createUploadedAttachmentFixture();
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
});

test("inaccessible linked sibling target requires signed material and refuses unsigned server targets", async () => {
  const fixture = await createUploadedAttachmentFixture();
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
  const initialAuthorization = authorization;

  const baseBinding = createFixtureBinding(fixture);
  const accessibleTarget = baseBinding.contentKeyBundle.targets[0];
  if (!accessibleTarget) throw new Error("Expected accessible target");
  const siblingContainerId = crypto.randomUUID();
  const siblingRecitedManifestHash = "b".repeat(64);
  const siblingKeyEpochId = crypto.randomUUID();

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
  const siblingTarget = {
    ...accessibleTarget,
    containerId: siblingContainerId,
    containerKeyEpoch: 1,
    containerKeyEpochId: siblingKeyEpochId,
    containerManifestHash: siblingRecitedManifestHash,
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
      targets: [accessibleTarget, siblingTarget],
    },
  };

  // Unsigned server-only documentKekTargets NEVER suffice: must fail closed.
  expect(() =>
    assertBlobWrapScopeVerified({
      authorization: multiContainerAuth,
      binding: multiContainerBinding,
      documentId: fixture.writerProjection.documentId,
      writerProjection: multiContainerProjection,
    }),
  ).toThrow(ProjectionDependencyUnavailableError);

  // Passes when anchored to cryptographically verified signed write targets.
  const verifiedWriteTargets = makeVerifiedBlobKekTargets({
    activeBindingIds: [baseBinding.bindingId],
    blobAccessManifestHash: baseBinding.blobKekTargets.blobAccessManifestHash,
    blobId: baseBinding.blobId,
    blobKeyTargetHash: baseBinding.blobKekTargets.blobKeyTargetHash,
    documentManifestHashes: [docManifestHash],
    linkedContainerKeyEpochIds: [
      accessibleTarget.containerKeyEpochId,
      siblingKeyEpochId,
    ],
    linkedContainerManifestHashes: [
      accessibleTarget.containerManifestHash,
      siblingRecitedManifestHash,
    ],
    organizationId: verifiedDocManifest.state.organizationId,
    targets: [
      {
        bindingId: accessibleTarget.bindingId,
        containerId: accessibleTarget.containerId,
        containerKeyEpoch: accessibleTarget.containerKeyEpoch,
        containerKeyEpochId: accessibleTarget.containerKeyEpochId,
        containerManifestHash: accessibleTarget.containerManifestHash,
        documentId: accessibleTarget.documentId,
      },
      {
        bindingId: siblingTarget.bindingId,
        containerId: siblingTarget.containerId,
        containerKeyEpoch: siblingTarget.containerKeyEpoch,
        containerKeyEpochId: siblingTarget.containerKeyEpochId,
        containerManifestHash: siblingTarget.containerManifestHash,
        documentId: siblingTarget.documentId,
      },
    ],
  });
  expect(() =>
    assertBlobWrapScopeVerified({
      authorization: multiContainerAuth,
      binding: multiContainerBinding,
      documentId: fixture.writerProjection.documentId,
      verifiedWriteTargets,
      writerProjection: multiContainerProjection,
    }),
  ).not.toThrow();

  // Stale cached projection racing a concurrent link to an unknown container
  // throws refreshable ProjectionDependencyUnavailableError (not tampering),
  // letting createAttachmentProofReader refresh once and succeed.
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
      verifiedWriteTargets,
      writerProjection: multiContainerProjection,
    }),
  ).toThrow(ProjectionDependencyUnavailableError);

  // Proof-reader recovery: stale projection lacks siblingContainerId; after one
  // refresh to multiContainerProjection, wrap-scope verification succeeds.
  let refreshes = 0;
  const proofReader = createAttachmentProofReader(
    {
      evictDocumentWriterProjection: () => undefined,
      getDocumentWriterProjection: async () => {
        refreshes += 1;
        return multiContainerProjection;
      },
    },
    fixture.writerProjection.documentId,
    async ({ writerProjection }) => {
      assertBlobWrapScopeVerified({
        authorization:
          writerProjection === multiContainerProjection
            ? multiContainerAuth
            : initialAuthorization,
        binding: multiContainerBinding,
        documentId: fixture.writerProjection.documentId,
        verifiedWriteTargets,
        writerProjection,
      });
      return "verified";
    },
  );
  expect(
    await proofReader({ writerProjection: fixture.writerProjection }),
  ).toBe("verified");
  expect(refreshes).toBe(1);

  // Rollback resistance: if the verified head manifest's verified event
  // (`verifiedHead.event.body`) has already rotated the sibling container to a
  // newer manifest hash, an older write-time verifiedWriteTargets tuple MUST
  // NOT allow rolling the sibling back to `siblingRecitedManifestHash`.
  const newerSiblingHash = "f".repeat(64);
  const rotatedHeadAuth: DocumentWriterProjectionAuthorization = {
    ...multiContainerAuth,
    documentManifestByHash: new Map([
      ...multiContainerAuth.documentManifestByHash,
      [
        docManifestHash,
        {
          ...linkedDocManifest,
          event: {
            ...linkedDocManifest.event,
            body: readKeyingCanonicalJson(
              {
                blobRewraps: [
                  {
                    blobId: baseBinding.blobId,
                    contentKeyEpoch:
                      baseBinding.contentKeyBundle.contentKeyEpoch,
                    targets: [
                      {
                        ...siblingTarget,
                        containerManifestHash: newerSiblingHash,
                        wrappingMetadata: { iv: "iv", suite: "aes-256-gcm" },
                      },
                    ],
                  },
                ],
                containerId: accessibleTarget.containerId,
                containerManifestHash: accessibleTarget.containerManifestHash,
                eventType: "document.link",
              },
              "rotated head body",
            ),
          },
        },
      ],
    ]),
  };
  expect(() =>
    assertBlobWrapScopeVerified({
      authorization: rotatedHeadAuth,
      binding: multiContainerBinding,
      documentId: fixture.writerProjection.documentId,
      verifiedWriteTargets,
      writerProjection: multiContainerProjection,
    }),
  ).toThrow(ProjectionDependencyUnavailableError);

  // Still requires projection refresh if an ACCESSIBLE container's manifest is missing,
  // even when verifiedWriteTargets names that target.
  const staleAccessibleTarget = {
    ...accessibleTarget,
    containerManifestHash: "d".repeat(64),
  };
  const staleAccessibleBinding = {
    ...baseBinding,
    contentKeyBundle: {
      ...baseBinding.contentKeyBundle,
      targets: [staleAccessibleTarget],
    },
  };
  expect(() =>
    assertBlobWrapScopeVerified({
      authorization: multiContainerAuth,
      binding: staleAccessibleBinding,
      documentId: fixture.writerProjection.documentId,
      verifiedWriteTargets,
      writerProjection: multiContainerProjection,
    }),
  ).toThrow(ProjectionDependencyUnavailableError);
});
