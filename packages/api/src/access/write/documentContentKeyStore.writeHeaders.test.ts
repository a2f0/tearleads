import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  assertCanonicalWriteHeaderPersistence,
  assertReusedContentRecordDomainRejected,
} from "../../../test/helpers/accessWrite/contentKeyFixtures";
import { listDocumentContentWriteHeaders } from "../read/documentContentKeyStore";
import {
  DocumentContentKeyBundleError,
  storeDocumentContentWriteHeader,
} from "./documentContentKeyStore";

const WRITE_HEADER_CONFLICT = new DocumentContentKeyBundleError(
  "Document write header conflict",
  409,
);

const storeDocumentHeader: Parameters<
  typeof assertCanonicalWriteHeaderPersistence
>[0]["storeHeader"] = ({ objectId, header, headerHash, entryId }) =>
  storeDocumentContentWriteHeader(
    {
      authorizationTargets: [],
      documentId: objectId,
      header,
      headerHash,
      updateId: entryId,
    },
    db,
  );

test("storeDocumentContentWriteHeader stores canonical headers by update id", async () => {
  await assertCanonicalWriteHeaderPersistence({
    objectKind: "document",
    wrongObjectKind: "blob",
    firstRecordId: "33333333-3333-4333-8333-333333333333",
    secondRecordId: "66666666-6666-4666-8666-666666666666",
    saltPrefix: "write-header",
    shareSecondHeaderManifest: true,
    conflictError: WRITE_HEADER_CONFLICT,
    mismatchError: new DocumentContentKeyBundleError(
      "Document write header does not match document",
      409,
    ),
    storeHeader: storeDocumentHeader,
    assertListed: async ({
      firstEntryId,
      firstHeader,
      firstHeaderHash,
      secondEntryId,
      secondHeader,
      secondHeaderHash,
    }) => {
      expect(
        await listDocumentContentWriteHeaders(
          [firstEntryId, secondEntryId],
          db,
        ),
      ).toEqual(
        new Map([
          [
            firstEntryId,
            {
              authorizationTargets: [],
              header: firstHeader,
              headerHash: firstHeaderHash,
            },
          ],
          [
            secondEntryId,
            {
              authorizationTargets: [],
              header: secondHeader,
              headerHash: secondHeaderHash,
            },
          ],
        ]),
      );
    },
  });
});

test("storeDocumentContentWriteHeader rejects reused content record domains", async () => {
  await assertReusedContentRecordDomainRejected({
    objectKind: "document",
    firstRecordId: "44444444-4444-4444-8444-444444444444",
    secondRecordId: "55555555-5555-4555-8555-555555555555",
    saltPrefix: "record-domain",
    conflictError: WRITE_HEADER_CONFLICT,
    storeHeader: storeDocumentHeader,
  });
});
