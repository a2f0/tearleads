import {
  createDocumentKeyingServiceClient,
  createPqcClient,
} from "@tearleads/core";
import {
  computeDocumentContentKeyKeyringHash,
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  deriveDocumentContentKeyCommitment,
  sealDocumentContentKeyKeyring,
  signDocumentContentKeyBundle,
  toFingerprint,
  verifyDocumentContentKeyBundle,
  verifyDocumentContentKeyKeyringEntry,
  verifyDocumentLinkSetManifest,
  verifyWriteHeader,
} from "@tearleads/crypto";
import { createWriteHeaderFixture } from "@tearleads/crypto/write-header-test-fixtures";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
  type SuiteContext,
} from "../suite";
import { createKeyingScenario } from "./keyingScenario";
import {
  accepted,
  artifact,
  obligationHolds,
  refused,
  verifyOperation,
  WRONG_HASH,
} from "./verification";

type Scenario = Awaited<ReturnType<typeof createKeyingScenario>>;

async function writeHeaderInput(scenario: Scenario) {
  const header = await createWriteHeaderFixture({
    dependencyManifestHashes: [scenario.container.manifestHash],
    accessManifestHash: scenario.documentManifest.manifestHash,
    objectId: scenario.documentId,
    organizationId: scenario.organizationId,
    signing: scenario.writerSigning,
    targetHash: scenario.documentKekTargets.documentKeyTargetHash,
    writerUserId: scenario.writerUserId,
  });
  return {
    documentAuthorization: {
      authorizingContainerPaths: [[scenario.container]],
      documentKekTargets: scenario.documentKekTargets,
      documentManifest: scenario.documentManifest,
    },
    expectedAccessManifestHash: scenario.documentManifest.manifestHash,
    expectedObject: {
      objectKind: "document" as const,
      objectId: scenario.documentId,
      organizationId: scenario.organizationId,
    },
    expectedTargetHash: scenario.documentKekTargets.documentKeyTargetHash,
    header,
    writerPublicKey: scenario.writerSigning.signingPublicKey,
  };
}

/** An epoch-2 bundle: a predecessor bridge and a sealed keyring to check. */
async function contentKeyBundleInput(scenario: Scenario) {
  const { documentId, organizationId, writerSigning } = scenario;
  const key1 = patternBytes(32, 17, 1);
  const key2 = patternBytes(32, 17, 2);
  const [commitment1, commitment2] = await Promise.all([
    deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    }),
    deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    }),
  ]);
  const predecessorBridge = await createDocumentContentKeyPredecessorBridge({
    documentId,
    predecessorContentKey: key1,
    predecessorEpoch: 1,
    predecessorCommitment: commitment1,
    successorContentKey: key2,
    successorEpoch: 2,
    successorCommitment: commitment2,
  });
  const sealedKeyring = await sealDocumentContentKeyKeyring({
    documentId,
    entries: [
      await verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry: {
          contentKeyEpoch: 1,
          contentKeyCommitment: commitment1,
          keyMaterial: key1,
        },
        expectedCommitment: commitment1,
      }),
    ],
    contentKeyEpoch: 2,
    successorContentKey: key2,
    successorContentKeyCommitment: commitment2,
  });
  const openingContainerManifestHashes = [scenario.container.manifestHash];
  const bundle = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId,
      organizationId,
      linkSetManifestHash: scenario.documentManifest.manifestHash,
      openingContainerManifestHashes,
      authorizingManifestHashes: openingContainerManifestHashes,
      contentKeyEpoch: 2,
      contentKeyCommitment: commitment2,
      predecessorBridgeHash:
        await computeDocumentContentKeyPredecessorBridgeHash(predecessorBridge),
      sealedKeyringHash:
        await computeDocumentContentKeyKeyringHash(sealedKeyring),
      signerUserId: scenario.writerUserId,
      signerDeviceId: "device-1",
      signerKeyFingerprint: await toFingerprint(writerSigning.signingPublicKey),
      signedAt: "2026-12-04T12:05:00.000Z",
    },
    writerSigning.signingPrivateKey,
  );
  return {
    bundle,
    signerPublicKey: writerSigning.signingPublicKey,
    expectedDocumentId: documentId,
    expectedOrganizationId: organizationId,
    expectedContentKeyEpoch: 2,
    expectedContentKeyCommitment: commitment2,
    expectedLinkSetManifestHash: scenario.documentManifest.manifestHash,
    expectedOpeningContainerManifestHashes: openingContainerManifestHashes,
    expectedAuthorizingManifestHashes: openingContainerManifestHashes,
    expectedPredecessorCommitment: commitment1,
    expectedSignerUserId: scenario.writerUserId,
    predecessorBridge,
    requireSealedKeyring: true,
    sealedKeyring,
  };
}

type ContentKeyBundleInput = Awaited<ReturnType<typeof contentKeyBundleInput>>;

/** A container path as the core reads one: no container here cites a principal. */
function pathContainers(path: readonly Scenario["container"][]) {
  return path.map(({ manifestHash, state }) => ({
    manifestHash,
    state: {
      containerId: state.containerId,
      organizationId: state.organizationId,
      parentContainerId: state.parentContainerId,
      parentManifestHash: state.parentManifestHash,
      systemSlot: state.systemSlot,
      directGrants: state.directGrants,
    },
    principals: [],
  }));
}

/**
 * The bundle through `@tearleads/core` directly: one call that checks all of
 * the bundle but its signature, and the signature it answers with checked by
 * the core's ML-DSA-87. Returns the bundle's hash, or null if refused.
 */
function coreContentKeyBundleVerifier(
  context: SuiteContext,
  input: ContentKeyBundleInput,
): () => Uint8Array | null {
  const keying = createDocumentKeyingServiceClient(context.transport);
  const pqc = createPqcClient(context.transport);
  const { bundle, signerPublicKey, predecessorBridge, sealedKeyring } = input;
  const { expectedContentKeyEpoch, requireSealedKeyring, ...expected } = input;
  const request = {
    bundle: artifact(bundle),
    signerPublicKey,
    expected: artifact({
      expectedDocumentId: expected.expectedDocumentId,
      expectedOrganizationId: expected.expectedOrganizationId,
      expectedContentKeyCommitment: expected.expectedContentKeyCommitment,
      expectedLinkSetManifestHash: expected.expectedLinkSetManifestHash,
      expectedOpeningContainerManifestHashes:
        expected.expectedOpeningContainerManifestHashes,
      expectedAuthorizingManifestHashes:
        expected.expectedAuthorizingManifestHashes,
      expectedPredecessorCommitment: expected.expectedPredecessorCommitment,
      expectedSignerUserId: expected.expectedSignerUserId,
      requireSealedKeyring,
    }),
    expectedContentKeyEpoch,
    predecessorBridge: artifact(predecessorBridge),
    sealedKeyring: artifact(sealedKeyring),
  };
  return () => {
    const { obligations, outcome } =
      keying.verifyDocumentContentKeyBundle(request);
    const held = obligations.every((obligation) =>
      obligationHolds(pqc, obligation),
    );
    return held && outcome.case === "value" ? outcome.value.bundleHash : null;
  };
}

type WriteHeaderInput = Awaited<ReturnType<typeof writeHeaderInput>>;

/**
 * The header through `@tearleads/core` directly: one call that checks all of
 * the header but its signature, with its writer's authorization through the
 * path to the document's container, and the signature it answers with
 * checked by the core's ML-DSA-87. Returns the header's hash, or null.
 */
function coreWriteHeaderVerifier(
  context: SuiteContext,
  input: WriteHeaderInput,
): () => Uint8Array | null {
  const keying = createDocumentKeyingServiceClient(context.transport);
  const pqc = createPqcClient(context.transport);
  const { documentKekTargets, documentManifest, authorizingContainerPaths } =
    input.documentAuthorization;
  const containers = pathContainers(authorizingContainerPaths.flat());
  const request = {
    header: artifact(input.header),
    writerPublicKey: input.writerPublicKey,
    evidence: artifact({
      expectedAccessManifestHash: input.expectedAccessManifestHash,
      expectedTargetHash: input.expectedTargetHash,
      expectedObject: input.expectedObject,
      historical: false,
      documentAuthorization: {
        documentManifest: {
          manifestHash: documentManifest.manifestHash,
          state: documentManifest.state,
        },
        documentKekTargets: {
          documentId: documentKekTargets.documentId,
          linkSetManifestHash: documentKekTargets.linkSetManifestHash,
          documentKeyTargetHash: documentKekTargets.documentKeyTargetHash,
          targets: documentKekTargets.targets,
        },
      },
    }),
    paths: artifact({
      document: {
        containers,
        chains: [containers.map((_, place) => place)],
        authorizingContainerPaths: [0, containers.length],
      },
    }),
  };
  return () => {
    const { obligations, outcome } = keying.verifyWriteHeader(request);
    const held = obligations.every((obligation) =>
      obligationHolds(pqc, obligation),
    );
    return held && obligations.length === 1 && outcome.case === "value"
      ? outcome.value.headerHash
      : null;
  };
}

type LinkSetManifestInput = Parameters<typeof verifyDocumentLinkSetManifest>[0];

/**
 * The manifest of a document's first link through `@tearleads/core`
 * directly: one call reads the event's body, derives the link set's state
 * and its manifest, checks the signer's write access through the path to
 * the linked container, and holds the manifest as received to the expected
 * hash. Returns the manifest's hash, or null for one that is refused.
 */
function coreLinkSetManifestVerifier(
  context: SuiteContext,
  { event, expectedManifestHash, manifest, ...input }: LinkSetManifestInput,
): () => string | null {
  const keying = createDocumentKeyingServiceClient(context.transport);
  const path = pathContainers(input.targetContainerPath ?? []);
  const request = {
    body: artifact(event.body),
    evidence: artifact({
      event: { eventHash: event.eventHash, event: event.event },
      previousManifest: null,
      historical: false,
      targetContainerPath: path,
    }),
    paths: artifact({
      containers: path,
      chains: [path.map((_, place) => place)],
      authorizingContainerPaths: [0, path.length],
    }),
    expectedManifestHash: {
      value: { case: "text" as const, value: expectedManifestHash },
    },
    manifest: artifact(manifest),
  };
  return () => {
    const { outcome } = keying.verifyDocumentLinkSetManifest(request);
    return outcome.case === "value" ? outcome.value.manifestHash : null;
  };
}

function hex(bytes: Uint8Array | null): string | null {
  return bytes && Buffer.from(bytes).toString("hex");
}

/** Each verifier refuses its artifact held to a hash that is not its own. */
async function checkRefusals(
  writeHeader: WriteHeaderInput,
  contentKeyBundle: ContentKeyBundleInput,
  linkSetManifest: LinkSetManifestInput,
): Promise<void> {
  crossCheck(
    (await refused(
      verifyWriteHeader({ ...writeHeader, expectedTargetHash: WRONG_HASH }),
    )) &&
      (await refused(
        verifyDocumentContentKeyBundle({
          ...contentKeyBundle,
          expectedContentKeyCommitment: WRONG_HASH,
        }),
      )) &&
      (await refused(
        verifyDocumentLinkSetManifest({
          ...linkSetManifest,
          expectedManifestHash: WRONG_HASH,
        }),
      )),
    "a document keying verifier accepts an artifact it should refuse",
  );
}

async function prepare(
  context: SuiteContext,
): Promise<readonly OperationSpec[]> {
  const scenario = await createKeyingScenario("benchmark-document");
  const writeHeader = await writeHeaderInput(scenario);
  const contentKeyBundle = await contentKeyBundleInput(scenario);
  const verifyContentKeyBundleInCore = coreContentKeyBundleVerifier(
    context,
    contentKeyBundle,
  );
  const linkSetManifest = {
    manifest: scenario.documentManifest.manifest,
    expectedManifestHash: scenario.documentManifest.manifestHash,
    event: scenario.documentEvent,
    targetContainerPath: [scenario.container],
    authorizingContainerPaths: [[scenario.container]],
  };

  const verifyLinkSetManifestInCore = coreLinkSetManifestVerifier(
    context,
    linkSetManifest,
  );

  const verifyWriteHeaderInCore = coreWriteHeaderVerifier(context, writeHeader);

  const verifiedHeader = await accepted(verifyWriteHeader(writeHeader));
  const verifiedBundle = await accepted(
    verifyDocumentContentKeyBundle(contentKeyBundle),
  );
  const verifiedManifest = await accepted(
    verifyDocumentLinkSetManifest(linkSetManifest),
  );
  crossCheck(
    hex(verifyContentKeyBundleInCore()) === verifiedBundle.bundleHash,
    "the core and @tearleads/crypto disagree on a content-key bundle",
  );
  crossCheck(
    hex(verifyWriteHeaderInCore()) === verifiedHeader.headerHash,
    "the core and @tearleads/crypto disagree on a write header",
  );
  crossCheck(
    verifyLinkSetManifestInCore() === verifiedManifest.manifestHash,
    "the core and @tearleads/crypto disagree on a link-set manifest",
  );
  await checkRefusals(writeHeader, contentKeyBundle, linkSetManifest);

  return [
    verifyOperation({
      id: "keying-document.verify-write-header",
      group: "Write header",
      label: "Verify an authorized document write header",
      iterationsPerSample: 120,
      subject: "write header",
      verify: () => verifyWriteHeader(writeHeader),
      acceptedByCore: () => verifyWriteHeaderInCore() !== null,
    }),
    verifyOperation({
      id: "keying-document.verify-content-key-bundle",
      group: "Document content key",
      label: "Verify an epoch-2 content-key bundle",
      iterationsPerSample: 120,
      subject: "content-key bundle",
      verify: () => verifyDocumentContentKeyBundle(contentKeyBundle),
      acceptedByCore: () => verifyContentKeyBundleInCore() !== null,
    }),
    verifyOperation({
      id: "keying-document.verify-link-set-manifest",
      group: "Document access",
      label: "Verify a document link-set manifest",
      iterationsPerSample: 600,
      subject: "link-set manifest",
      verify: () => verifyDocumentLinkSetManifest(linkSetManifest),
      acceptedByCore: () => verifyLinkSetManifestInCore() !== null,
    }),
  ];
}

/** Slice 3A: write headers, document content keys, and document access. */
export const keyingDocumentSuite: BenchmarkSuite = {
  id: "keying-document",
  label: "Document keying verification",
  prepare,
};
