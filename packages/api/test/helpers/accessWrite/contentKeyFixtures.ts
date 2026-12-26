import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  type WriteHeader,
} from "@tearleads/crypto";
import { resolveCurrentDocumentKekTargets } from "../../../src/access/read/documentKekTargets";
import { storeDocumentContentKeyBundle } from "../../../src/access/write/documentContentKeyStore";
import {
  signedDocumentContentKeyBundleInput,
  targetEnvelopes,
} from "../documentContentKeyStoreFixtures";
import { hashOf } from "../keyingLabelHash";

async function createCanonicalWriteHeader(input: {
  readonly objectKind: "document" | "blob";
  readonly objectId: string;
  readonly organizationId: string;
  readonly contentRecordId: string;
  readonly metadataSalt: string;
}): Promise<WriteHeader> {
  const nonceDomainHash = await computeContentRecordNonceDomainHash({
    version: 1,
    organizationId: input.organizationId,
    objectKind: input.objectKind,
    objectId: input.objectId,
    contentKeyEpoch: 1,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: input.contentRecordId,
  });

  return {
    dependencyManifestHashes: [],
    version: 1,
    organizationId: input.organizationId,
    objectKind: input.objectKind,
    objectId: input.objectId,
    accessManifestHash: await hashOf(`${input.metadataSalt}:manifest`),
    contentKeyEpoch: 1,
    targetHash: await hashOf(`${input.metadataSalt}:targets`),
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: input.contentRecordId,
    nonceDomainHash,
    metadataHash: await hashOf(`${input.metadataSalt}:metadata`),
    ciphertextHash: await hashOf(`${input.metadataSalt}:ciphertext`),
    writerUserId: crypto.randomUUID(),
    writerDeviceId: "device-1",
    writerKeyFingerprint: await hashOf(`${input.metadataSalt}:writer`),
    signedAt: new Date().toISOString(),
    signature: `${input.metadataSalt}:signature`,
  };
}

export async function assertReusedContentRecordDomainRejected(input: {
  readonly objectKind: "document" | "blob";
  readonly firstRecordId: string;
  readonly secondRecordId: string;
  readonly saltPrefix: string;
  readonly conflictError: Error;
  readonly storeHeader: (args: {
    readonly objectId: string;
    readonly header: WriteHeader;
    readonly headerHash: string;
    readonly entryId: string;
  }) => Promise<unknown>;
}) {
  const objectId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const header = await createCanonicalWriteHeader({
    objectKind: input.objectKind,
    objectId,
    organizationId,
    contentRecordId: input.firstRecordId,
    metadataSalt: input.saltPrefix,
  });

  await input.storeHeader({
    objectId,
    header,
    headerHash: await hashOf(`${input.saltPrefix}-header`),
    entryId: crypto.randomUUID(),
  });

  await expect(
    input.storeHeader({
      objectId,
      header: {
        ...header,
        metadataHash: await hashOf(`${input.saltPrefix}-duplicate-record-meta`),
        ciphertextHash: await hashOf(
          `${input.saltPrefix}-duplicate-record-cipher`,
        ),
        signature: `${input.saltPrefix}-signature-2`,
      },
      headerHash: await hashOf(`${input.saltPrefix}-duplicate-record-header`),
      entryId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject(input.conflictError);

  await expect(
    input.storeHeader({
      objectId,
      header: {
        ...header,
        contentRecordId: input.secondRecordId,
        metadataHash: await hashOf(`${input.saltPrefix}-duplicate-domain-meta`),
        ciphertextHash: await hashOf(
          `${input.saltPrefix}-duplicate-domain-cipher`,
        ),
        signature: `${input.saltPrefix}-signature-3`,
      },
      headerHash: await hashOf(`${input.saltPrefix}-duplicate-domain-header`),
      entryId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject(input.conflictError);
}

export async function assertCanonicalWriteHeaderPersistence(input: {
  readonly objectKind: "document" | "blob";
  readonly wrongObjectKind: "document" | "blob";
  readonly firstRecordId: string;
  readonly secondRecordId: string;
  readonly saltPrefix: string;
  readonly shareSecondHeaderManifest?: boolean;
  readonly conflictError: Error;
  readonly mismatchError: Error;
  readonly storeHeader: (args: {
    readonly objectId: string;
    readonly header: WriteHeader;
    readonly headerHash: string;
    readonly entryId: string;
  }) => Promise<unknown>;
  readonly assertListed: (args: {
    readonly firstEntryId: string;
    readonly firstHeader: WriteHeader;
    readonly firstHeaderHash: string;
    readonly secondEntryId: string;
    readonly secondHeader: WriteHeader;
    readonly secondHeaderHash: string;
  }) => Promise<void>;
}) {
  const firstEntryId = crypto.randomUUID();
  const objectId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const firstHeader = await createCanonicalWriteHeader({
    objectKind: input.objectKind,
    objectId,
    organizationId,
    contentRecordId: input.firstRecordId,
    metadataSalt: input.saltPrefix,
  });
  const firstHeaderHash = await hashOf(input.saltPrefix);

  await input.storeHeader({
    objectId,
    header: firstHeader,
    headerHash: firstHeaderHash,
    entryId: firstEntryId,
  });
  await input.storeHeader({
    objectId,
    header: firstHeader,
    headerHash: firstHeaderHash,
    entryId: firstEntryId,
  });

  await expect(
    input.storeHeader({
      objectId,
      header: firstHeader,
      headerHash: await hashOf(`${input.saltPrefix}-conflict`),
      entryId: firstEntryId,
    }),
  ).rejects.toMatchObject(input.conflictError);
  await expect(
    input.storeHeader({
      objectId,
      header: firstHeader,
      headerHash: firstHeaderHash,
      entryId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject(input.conflictError);
  await expect(
    input.storeHeader({
      objectId,
      header: { ...firstHeader, objectKind: input.wrongObjectKind },
      headerHash: await hashOf(`${input.saltPrefix}-wrong-object`),
      entryId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject(input.mismatchError);

  const secondEntryId = crypto.randomUUID();
  const secondCanonical = await createCanonicalWriteHeader({
    objectKind: input.objectKind,
    objectId,
    organizationId,
    contentRecordId: input.secondRecordId,
    metadataSalt: `${input.saltPrefix}-second`,
  });
  const secondHeader: WriteHeader = input.shareSecondHeaderManifest
    ? {
        ...firstHeader,
        contentRecordId: secondCanonical.contentRecordId,
        nonceDomainHash: secondCanonical.nonceDomainHash,
        metadataHash: secondCanonical.metadataHash,
        ciphertextHash: secondCanonical.ciphertextHash,
        signature: secondCanonical.signature,
      }
    : secondCanonical;
  const secondHeaderHash = await hashOf(`${input.saltPrefix}-second`);
  await input.storeHeader({
    objectId,
    header: secondHeader,
    headerHash: secondHeaderHash,
    entryId: secondEntryId,
  });

  await input.assertListed({
    firstEntryId,
    firstHeader,
    firstHeaderHash,
    secondEntryId,
    secondHeader,
    secondHeaderHash,
  });
}

export async function storeInitialDocumentBundleForSetup(documentId: string) {
  const initialTargets = await resolveCurrentDocumentKekTargets(documentId, db);
  const initialEnvelopes = targetEnvelopes(initialTargets);
  const createdBundle = await storeDocumentContentKeyBundle(
    await signedDocumentContentKeyBundleInput({
      contentKeyEpoch: 1,
      documentId,
      resolvedTargets: initialTargets,
      targets: initialEnvelopes,
    }),
    db,
  );
  return { initialTargets, initialEnvelopes, createdBundle };
}

export async function storeDocumentBundleAttempt(input: {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly resolvedTargets: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargets>
  >;
  readonly targets: ReturnType<typeof targetEnvelopes>;
  readonly includeSignedBundle?: boolean;
  readonly targetHash?: string;
}) {
  return storeDocumentContentKeyBundle(
    await signedDocumentContentKeyBundleInput({
      contentKeyEpoch: input.contentKeyEpoch,
      documentId: input.documentId,
      resolvedTargets: input.resolvedTargets,
      targets: input.targets,
      ...(input.includeSignedBundle !== undefined
        ? { includeSignedBundle: input.includeSignedBundle }
        : {}),
      ...(input.targetHash !== undefined
        ? { targetHash: input.targetHash }
        : {}),
    }),
    db,
  );
}
