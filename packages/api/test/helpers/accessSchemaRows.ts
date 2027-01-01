import { db } from "@tearleads/api-shared/postgres";
import type { WriteHeader } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

const contentRecordEncryptionSuite = "aes-256-gcm-hkdf-sha256-record-key";

export function fixtureHash(label: string) {
  return `schema-test:${label}:${crypto.randomUUID()}`;
}

/** The rows of `column`'s table where it holds `value`. */
export function storedRows(column: AnyPgColumn, value: string) {
  return db.select().from(column.table).where(eq(column, value));
}

/** Ids of one container and its manifest that schema rows point at. */
export function createLinkedContainerIds() {
  return {
    containerId: crypto.randomUUID(),
    containerKeyEpochId: fixtureHash("container-key-epoch"),
    containerManifestHash: fixtureHash("container-manifest"),
    documentId: crypto.randomUUID(),
    organizationId: crypto.randomUUID(),
    writerUserId: crypto.randomUUID(),
  };
}

/** The values that the content key rows of one `objectKind` have in common. */
export function createContentKeyRows(objectKind: "blob" | "document") {
  const ids = createLinkedContainerIds();
  const { containerId, containerKeyEpochId, containerManifestHash } = ids;
  const objectId =
    objectKind === "document" ? ids.documentId : crypto.randomUUID();
  const accessManifestHash = fixtureHash(`${objectKind}-manifest`);
  const targetHash = fixtureHash(`${objectKind}-target`);
  const content = {
    organizationId: ids.organizationId,
    contentKeyEpoch: 1,
    contentRecordId: fixtureHash(`${objectKind}-content-record`),
    nonceDomainHash: fixtureHash(`${objectKind}-nonce-domain`),
  };
  const header: WriteHeader = {
    ...content,
    version: 1,
    dependencyManifestHashes: [],
    objectKind,
    objectId,
    accessManifestHash,
    targetHash,
    encryptionSuite: contentRecordEncryptionSuite,
    metadataHash: fixtureHash(`${objectKind}:metadata`),
    ciphertextHash: fixtureHash(`${objectKind}:ciphertext`),
    writerUserId: ids.writerUserId,
    writerDeviceId: "schema-test-device",
    writerKeyFingerprint: fixtureHash(`${objectKind}:writer-key`),
    signedAt: new Date().toISOString(),
    signature: fixtureHash(`${objectKind}:signature`),
  };
  return {
    ids,
    objectId,
    accessManifestHash,
    targetHash,
    epochId: crypto.randomUUID(),
    containerKey: {
      containerId,
      containerManifestHash,
      containerKeyEpochId,
      containerKeyEpoch: 1,
    },
    wrap: {
      wrappedKey: fixtureHash(`${objectKind}-wrapped-key`),
      wrappingMetadata: {
        suite: "schema-test-wrap",
        iv: fixtureHash("wrap-iv"),
      },
    },
    headerRow: {
      ...content,
      headerHash: fixtureHash(`${objectKind}-header`),
      header,
    },
  };
}
