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
} from "../suite";
import { createKeyingScenario } from "./keyingScenario";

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

async function prepare(): Promise<readonly OperationSpec[]> {
  const scenario = await createKeyingScenario("benchmark-document");
  const writeHeader = await writeHeaderInput(scenario);
  const contentKeyBundle = await contentKeyBundleInput(scenario);
  const linkSetManifest = {
    manifest: scenario.documentManifest.manifest,
    expectedManifestHash: scenario.documentManifest.manifestHash,
    event: scenario.documentEvent,
    targetContainerPath: [scenario.container],
    authorizingContainerPaths: [[scenario.container]],
  };

  const verifiedHeader = await verifyWriteHeader(writeHeader);
  const verifiedBundle = await verifyDocumentContentKeyBundle(contentKeyBundle);
  const verifiedManifest = await verifyDocumentLinkSetManifest(linkSetManifest);
  if (!verifiedHeader.ok) throw verifiedHeader.error;
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  if (!verifiedManifest.ok) throw verifiedManifest.error;
  crossCheck(
    !(
      await verifyWriteHeader({
        ...writeHeader,
        expectedTargetHash: "0".repeat(64),
      })
    ).ok &&
      !(
        await verifyDocumentContentKeyBundle({
          ...contentKeyBundle,
          expectedContentKeyCommitment: "0".repeat(64),
        })
      ).ok &&
      !(
        await verifyDocumentLinkSetManifest({
          ...linkSetManifest,
          expectedManifestHash: "0".repeat(64),
        })
      ).ok,
    "a document keying verifier accepts an artifact it should refuse",
  );

  return [
    {
      id: "keying-document.verify-write-header",
      group: "Write header",
      label: "Verify an authorized document write header",
      iterationsPerSample: 120,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyWriteHeader(writeHeader)).ok) {
          throw new Error("write header refused");
        }
      },
    },
    {
      id: "keying-document.verify-content-key-bundle",
      group: "Document content key",
      label: "Verify an epoch-2 content-key bundle",
      iterationsPerSample: 120,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyDocumentContentKeyBundle(contentKeyBundle)).ok) {
          throw new Error("content-key bundle refused");
        }
      },
    },
    {
      id: "keying-document.verify-link-set-manifest",
      group: "Document access",
      label: "Verify a document link-set manifest",
      iterationsPerSample: 600,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyDocumentLinkSetManifest(linkSetManifest)).ok) {
          throw new Error("link-set manifest refused");
        }
      },
    },
  ];
}

/** Slice 3A: write headers, document content keys, and document access. */
export const keyingDocumentSuite: BenchmarkSuite = {
  id: "keying-document",
  label: "Document keying verification",
  prepare,
};
