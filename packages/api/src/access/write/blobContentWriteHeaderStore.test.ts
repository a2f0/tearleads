import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { BlobWriteAuthorization } from "@tearleads/api-shared/schema";
import type { WriteHeader } from "@tearleads/crypto";
import {
  assertCanonicalWriteHeaderPersistence,
  assertReusedContentRecordDomainRejected,
} from "../../../test/helpers/accessWrite/contentKeyFixtures";
import {
  BlobContentKeyBundleError,
  listBlobContentWriteHeaders,
} from "../read/blobContentKeyStore";
import { storeBlobContentWriteHeader } from "./blobContentKeyStore";

const BLOB_HEADER_CONFLICT = new BlobContentKeyBundleError(
  "Blob write header conflict",
  409,
);

function blobWriteAuthorization(header: WriteHeader): BlobWriteAuthorization {
  return {
    activeBindingIds: [],
    blobAccessManifestHash: header.accessManifestHash,
    blobId: header.objectId,
    blobKeyTargetHash: header.targetHash,
    documentManifestHashes: [],
    linkedContainerKeyEpochIds: [],
    linkedContainerManifestHashes: [],
    organizationId: header.organizationId,
    targets: [],
  };
}

const storeBlobHeader: Parameters<
  typeof assertCanonicalWriteHeaderPersistence
>[0]["storeHeader"] = ({ objectId, header, headerHash, entryId }) =>
  storeBlobContentWriteHeader(
    {
      authorization: blobWriteAuthorization(header),
      blobId: objectId,
      header,
      headerHash,
      recordId: entryId,
    },
    db,
  );

test("storeBlobContentWriteHeader stores canonical headers by record id", async () => {
  await assertCanonicalWriteHeaderPersistence({
    objectKind: "blob",
    wrongObjectKind: "document",
    firstRecordId: "66666666-6666-4666-8666-666666666666",
    secondRecordId: "99999999-9999-4999-8999-999999999999",
    saltPrefix: "blob-write-header",
    conflictError: BLOB_HEADER_CONFLICT,
    mismatchError: new BlobContentKeyBundleError(
      "Blob write header does not match blob",
      409,
    ),
    storeHeader: storeBlobHeader,
    assertListed: async ({
      firstEntryId,
      firstHeader,
      firstHeaderHash,
      secondEntryId,
      secondHeader,
      secondHeaderHash,
    }) => {
      expect(
        await listBlobContentWriteHeaders([firstEntryId, secondEntryId], db),
      ).toEqual(
        new Map([
          [
            firstEntryId,
            {
              authorization: blobWriteAuthorization(firstHeader),
              header: firstHeader,
              headerHash: firstHeaderHash,
            },
          ],
          [
            secondEntryId,
            {
              authorization: blobWriteAuthorization(secondHeader),
              header: secondHeader,
              headerHash: secondHeaderHash,
            },
          ],
        ]),
      );
    },
  });
});

test("storeBlobContentWriteHeader rejects reused content record domains", async () => {
  await assertReusedContentRecordDomainRejected({
    objectKind: "blob",
    firstRecordId: "77777777-7777-4777-8777-777777777777",
    secondRecordId: "88888888-8888-4888-8888-888888888888",
    saltPrefix: "blob-record-domain",
    conflictError: BLOB_HEADER_CONFLICT,
    storeHeader: storeBlobHeader,
  });
});
