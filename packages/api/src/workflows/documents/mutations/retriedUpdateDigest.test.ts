import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documentUpdates } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { traceDocumentCreate } from "../../../../test/helpers/documentCreateTouchFixture";
import { peerSpan } from "../../../../test/helpers/documents/documentPeerOwnership";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import {
  createDocumentViaRoute,
  postSignedSyncUpdate,
} from "../../../../test/helpers/documentWorkflows/syncMutationFixtures";

const CONTENT_COLUMNS = [
  "encrypted_data",
  "dependency_version_vector",
  "partial_start_version_vector",
  "partial_end_version_vector",
  "plaintext_hash",
];

async function writtenUpdate() {
  const { created, owner, root } = await createDocumentViaRoute();
  const { request, responseBody, updateId } = await postSignedSyncUpdate({
    created,
    declaredSpan: peerSpan("5150", 0, 3),
    owner,
    root,
  });
  return { documentId: created.id, owner, request, responseBody, updateId };
}

/**
 * The read that matches a request's update ids against stored rows: the one
 * that selects each named row's document to refuse ids from other documents.
 */
function existingRowLookups(queries: readonly { readonly sql: string }[]) {
  return queries.filter(({ sql }) => {
    // The pull that follows reads update rows by id too, with their write
    // headers; the match reads none.
    const from = sql.indexOf(' from "document_updates" where ');
    return (
      sql.startsWith("select ") &&
      from > 0 &&
      sql.slice(0, from).includes('"document_id"') &&
      sql.slice(0, from).includes("sha256(") &&
      sql.includes('"document_updates"."id" in')
    );
  });
}

test("a retried update is matched by digest without loading stored content", async () => {
  const { documentId, owner, request, responseBody, updateId } =
    await writtenUpdate();
  const [storedUpdate] = await db
    .select({ createdAt: documentUpdates.createdAt })
    .from(documentUpdates)
    .where(eq(documentUpdates.id, updateId));
  invariant(storedUpdate, "expected stored document_updates row");
  const expectedCreatedAt = {
    [updateId]: storedUpdate.createdAt.toISOString(),
  };
  expect(responseBody.acceptedOutgoingUpdateCreatedAt).toEqual(
    expectedCreatedAt,
  );

  const retry = await traceDocumentCreate(async () =>
    postDocumentRoute(owner.token, documentId, "sync", request),
  );

  expect(retry.result.status).toBe(200);
  const retryBody = await retry.result.json();
  expect(retryBody.acceptedOutgoingUpdateIds).toEqual(
    request.outgoingUpdates.map((update) => update.id),
  );
  expect(retryBody.acceptedOutgoingUpdateCreatedAt).toEqual(expectedCreatedAt);
  const lookups = existingRowLookups(retry.queries);
  expect(lookups.length).toBeGreaterThan(0);
  for (const { sql } of lookups) {
    // Each content column is read inside a digest and nowhere else.
    const digests = sql.match(/sha256\(convert_to\(.*?, 'UTF8'\)\)/g) ?? [];
    expect(digests).toHaveLength(CONTENT_COLUMNS.length);
    const outsideDigests = digests.reduce(
      (rest, digest) => rest.replace(digest, ""),
      sql,
    );
    for (const column of CONTENT_COLUMNS) {
      const reference = `"${column}"`;
      expect(
        digests.filter((digest) => digest.includes(reference)),
      ).toHaveLength(1);
      expect(outsideDigests).not.toContain(reference);
    }
  }
}, 30_000);

test("a retried id whose content changed is still an id conflict", async () => {
  const { documentId, owner, request } = await writtenUpdate();
  const [update, ...rest] = request.outgoingUpdates;
  invariant(update, "expected an outgoing update");

  const response = await postDocumentRoute(owner.token, documentId, "sync", {
    ...request,
    outgoingUpdates: [
      { ...update, encryptedData: `${update.encryptedData}A` },
      ...rest,
    ],
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "document_sync_update_id_conflict",
  });
}, 30_000);
