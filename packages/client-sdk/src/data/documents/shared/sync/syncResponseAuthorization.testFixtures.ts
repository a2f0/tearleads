import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import { createVerifiedDocumentAccessEvent } from "@tearleads/crypto/access-event-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import { createWriteHeaderFixture } from "@tearleads/crypto/write-header-test-fixtures";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  type createScenario,
  grantBy,
  manifestBundle,
  type Signer,
} from "../../../../../test/helpers/data/ancestorCitationScenario";
import { signEpoch1BundleWithSigner } from "../../../../../test/helpers/data/signedContentKeyBundleFixture";
import { verifyDocumentWriterProjectionAuthorization } from "../../../keyingProjectionVerification";
import { KeyingCheckpointRepository } from "../../../persistence/keyingCheckpoints/keyingCheckpointRepository";
import { openPrincipalPolicyBundleReader } from "../../../persistence/principalPolicy/principalPolicyBundleRepository";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import { documentWriteAuthorizationForHeader } from "./syncResponseAuthorization";

type Scenario = Awaited<ReturnType<typeof createScenario>>;
type ContainerHead = Scenario["root1"];
type HistoricalWriteInput = {
  readonly root2: ContainerHead;
  readonly scenario: Scenario;
  readonly signer: Signer;
};

/** The document link `signer` committed under child1, and its content key. */
async function linkUnderChild1({ scenario, signer }: HistoricalWriteInput) {
  const { child1, root1 } = scenario;
  if (!child1.state.containerKeyEpochId)
    throw new Error("Expected child key epoch");
  const documentId = "historical-write-document";
  const organizationId = root1.state.organizationId;
  const event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      eventType: "document.link",
      containerId: child1.state.containerId,
      containerManifestHash: child1.manifestHash,
    },
    dependencyManifestHashes: [root1.manifestHash, child1.manifestHash],
    objectId: documentId,
    organizationId,
    previousManifestHash: null,
    signer: signer.keyPair,
    signerUserId: signer.userId,
  });
  const document = await createDocumentLinkSetManifestFixture({
    documentId,
    event,
    linkedContainerIds: [child1.state.containerId],
    organizationId,
  });
  const targets = [
    {
      containerId: child1.state.containerId,
      containerKeyEpoch: 1,
      containerKeyEpochId: child1.state.containerKeyEpochId,
      containerManifestHash: child1.manifestHash,
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const contentKeyBundle = {
    documentId,
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: document.manifestHash,
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle: await signEpoch1BundleWithSigner({
      authorizingManifestHashes: [root1.manifestHash, child1.manifestHash],
      contentKeyCommitment: "c".repeat(64),
      documentId,
      linkSetManifestHash: document.manifestHash,
      openingContainerManifestHashes: [child1.manifestHash],
      organizationId,
      signer,
    }),
    targetHash,
    targets: targets.map((target) => ({
      ...target,
      wrappedKey: "unused-by-authorization",
      wrappingMetadata: {},
    })),
  };
  return {
    contentKeyBundle,
    document,
    documentId,
    event,
    organizationId,
    targetHash,
    targets,
  };
}

/**
 * Only the newer [root2, child2] path is grouped. The old target and its
 * parent are real signed predecessors verified recursively, not synthetic
 * branded heads.
 */
function historicalWriterProjection(
  { root2, scenario }: HistoricalWriteInput,
  child2: ContainerHead,
  linked: Awaited<ReturnType<typeof linkUnderChild1>>,
): DocumentWriterProjectionResponse {
  const { contentKeyBundle, document, documentId, event, targets } = linked;
  return {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    documentId,
    documentManifest: {
      event: {
        body: event.body,
        event: { ...event.event },
        eventHash: event.eventHash,
      },
      manifest: { ...document.manifest },
      manifestHash: document.manifestHash,
      state: { ...document.state },
    },
    documentManifestHistory: [],
    documentManifestContainerPaths: [[root2, child2].map(manifestBundle)],
    documentContainerManifestHistory: [scenario.root1, scenario.child1].map(
      manifestBundle,
    ),
    authorizingContainerPaths: [],
    contentKeyBundle,
    documentKekTargets: {
      documentId,
      documentKeyTargetHash: linked.targetHash,
      linkSetManifestHash: document.manifestHash,
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      linkedContainerManifestHashes: [scenario.child1.manifestHash],
      targets,
    },
  };
}

/**
 * A document `signer` linked under child1 citing root1, served after `root2`
 * and a child2 grant, once its writer projection is verified into `execSql`.
 */
export async function verifyHistoricalWriteDocument(
  execSql: ExecSql,
  input: HistoricalWriteInput,
) {
  const { alice, child1 } = input.scenario;
  const child2 = await grantBy({
    cited: [input.root2.manifestHash, child1.manifestHash],
    previous: child1,
    signer: alice,
    subjectId: "another-reader",
  });
  const linked = await linkUnderChild1(input);
  const { contentKeyBundle, documentId, organizationId } = linked;
  const { targetHash, targets } = linked;
  const source = await verifyDocumentWriterProjectionAuthorization({
    execSql,
    openPrincipalPolicyBundleReader,
    projection: historicalWriterProjection(input, child2, linked),
    resolveUserKey: input.scenario.resolveUserKey,
  });
  const manifestHash = linked.document.manifestHash;
  return {
    /** The write authorization for a header citing `dependencyManifestHashes`. */
    authorizationFor: (dependencyManifestHashes: readonly string[]) =>
      documentWriteAuthorizationForHeader({
        allowMissingAuthorization: false,
        authorizationTargets: targets,
        contentKeyBundle,
        dependencyManifestHashes: [...dependencyManifestHashes].sort(),
        manifestHash,
        plan: {
          documentId,
          organizationId,
          documentWriterAuthorization: source,
        },
        targetHash,
      }),
    contentKeyBundle,
    documentId,
    /** A header `writer` signed citing `dependencyManifestHashes`. */
    headerBy: (writer: Signer, dependencyManifestHashes: string[]) =>
      createWriteHeaderFixture({
        accessManifestHash: manifestHash,
        dependencyManifestHashes,
        objectId: documentId,
        organizationId,
        signing: writer.keyPair,
        targetHash,
        writerUserId: writer.userId,
      }),
    manifestHash,
    organizationId,
    /** The document manifest hash the verification pinned. */
    pinnedManifestHash: async () =>
      (
        await new KeyingCheckpointRepository(
          execSql,
        ).loadAccessManifestCheckpoint("document", organizationId, documentId)
      )?.manifestHash,
    source,
    targetHash,
  };
}
