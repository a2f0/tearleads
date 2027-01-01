import { test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  assertCanonicalWriteHeaderPersistence,
  assertReusedContentRecordDomainRejected,
  type StoreWriteHeader,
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

const storeDocumentHeader: StoreWriteHeader = ({
  objectId,
  header,
  headerHash,
  entryId,
}) =>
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

const DOCUMENT_HEADERS = {
  objectKind: "document" as const,
  conflictError: WRITE_HEADER_CONFLICT,
  storeHeader: storeDocumentHeader,
};

test("storeDocumentContentWriteHeader stores canonical headers by update id", async () => {
  await assertCanonicalWriteHeaderPersistence({
    ...DOCUMENT_HEADERS,
    wrongObjectKind: "blob",
    firstRecordId: "33333333-3333-4333-8333-333333333333",
    secondRecordId: "66666666-6666-4666-8666-666666666666",
    saltPrefix: "write-header",
    shareSecondHeaderManifest: true,
    mismatchError: new DocumentContentKeyBundleError(
      "Document write header does not match document",
      409,
    ),
    listHeaders: (entryIds) => listDocumentContentWriteHeaders(entryIds, db),
    listedEntry: (header, headerHash) => ({
      authorizationTargets: [],
      header,
      headerHash,
    }),
  });
});

test("storeDocumentContentWriteHeader rejects reused content record domains", async () => {
  await assertReusedContentRecordDomainRejected({
    ...DOCUMENT_HEADERS,
    firstRecordId: "44444444-4444-4444-8444-444444444444",
    secondRecordId: "55555555-5555-4555-8555-555555555555",
    saltPrefix: "record-domain",
  });
});
