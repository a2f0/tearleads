import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documents,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { asc, eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { fixtureDocumentContentKeyCommitment } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";
import { postDocumentSync } from "../../../test/helpers/staleBundleHealKit";
import { routeApp } from "../../routeApp";

const OTHER_COMMITMENT = "d".repeat(64);
const ENVELOPE_MISMATCH =
  "Document update envelope does not commit to its epoch's content key";
const BUNDLE_MISMATCH =
  "Document content-key commitment does not match its epoch";

async function ownedDocument() {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const created = await createDocument({ owner, root });
  return { created, owner, root };
}

async function postJson(token: string, path: string, body: unknown) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function storedCommitments(documentId: string) {
  return db
    .select({
      contentKeyCommitment: documentContentKeyEpochs.contentKeyCommitment,
      contentKeyEpoch: documentContentKeyEpochs.contentKeyEpoch,
    })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId))
    .orderBy(asc(documentContentKeyEpochs.contentKeyEpoch));
}

async function storedUpdateIds(documentId: string) {
  const rows = await db
    .select({ id: documentUpdates.id })
    .from(documentUpdates)
    .where(eq(documentUpdates.documentId, documentId));
  return rows.map((row) => row.id);
}

test("a document's first epoch stores the commitment its create declared", async () => {
  const { created } = await ownedDocument();
  expect(await storedCommitments(created.id)).toEqual([
    {
      contentKeyCommitment: created.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: 1,
    },
  ]);
});

test("an update committing to another key than its epoch's is refused", async () => {
  const { created, owner, root } = await ownedDocument();
  const mismatched = await createSignedDocumentSyncRequest({
    contentKeyCommitment: OTHER_COMMITMENT,
    created,
    owner,
    root,
  });
  const refused = await postDocumentSync(owner, created.id, mismatched.request);
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe(ENVELOPE_MISMATCH);
  expect(await storedUpdateIds(created.id)).not.toContain(mismatched.updateId);

  const honest = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  expect(
    (await postDocumentSync(owner, created.id, honest.request)).status,
  ).toBe(200);
});

test("a sync carrying its epoch's bundle must repeat its commitment", async () => {
  const { created, owner, root } = await ownedDocument();
  const carried = await createSignedDocumentSyncRequest({
    created,
    includeContentKeyBundle: true,
    owner,
    root,
  });
  const bundle = carried.request.contentKeyBundle;
  if (!bundle) throw new Error("expected a carried bundle");
  // The envelope stays honest: only the carried bundle names another key.
  const refused = await postDocumentSync(owner, created.id, {
    ...carried.request,
    contentKeyBundle: { ...bundle, contentKeyCommitment: OTHER_COMMITMENT },
  });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe(BUNDLE_MISMATCH);
  expect(await storedUpdateIds(created.id)).not.toContain(carried.updateId);
  expect(await storedCommitments(created.id)).toEqual([
    {
      contentKeyCommitment: created.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: 1,
    },
  ]);

  expect(
    (await postDocumentSync(owner, created.id, carried.request)).status,
  ).toBe(200);
});

test("a create's seed must commit to the key its bundle opens", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const create = await createDocumentRequest({ owner, root });
  const documentId = String(Reflect.get(create.event, "objectId"));
  const planned = {
    accessManifest: { state: create.event },
    contentKeyBundle: create.contentKeyBundle,
    id: documentId,
  } as unknown as CreatedDocumentFixture;
  const seeded = async (contentKeyCommitment?: string) => {
    const { request } = await createSignedDocumentSyncRequest({
      contentKeyCommitment,
      created: planned,
      owner,
      root,
    });
    return {
      ...create,
      initialSync: { outgoingUpdates: request.outgoingUpdates },
    };
  };

  const refused = await postJson(
    owner.token,
    "/documents",
    await seeded(OTHER_COMMITMENT),
  );
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe(ENVELOPE_MISMATCH);
  const stored = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, documentId));
  expect(stored).toEqual([]);

  expect(
    (await postJson(owner.token, "/documents", await seeded())).status,
  ).toBe(200);
});

test("a link must repeat the commitment of the epoch it carries", async () => {
  const { created, owner, root } = await ownedDocument();
  const child = await createChildContainer({ parent: root, signer: owner });
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: created,
    owner,
    root,
  });
  const refused = await postJson(owner.token, `/documents/${created.id}/link`, {
    ...linkRequest,
    contentKeyBundle: {
      ...linkRequest.contentKeyBundle,
      contentKeyCommitment: OTHER_COMMITMENT,
    },
  });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe(BUNDLE_MISMATCH);
  expect(await storedCommitments(created.id)).toEqual([
    {
      contentKeyCommitment: created.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: 1,
    },
  ]);

  const linked = await postJson(
    owner.token,
    `/documents/${created.id}/link`,
    linkRequest,
  );
  expect(linked.status).toBe(200);
});

test("an unlink opens its epoch under a new commitment that subsequent updates must carry", async () => {
  const { created, owner, root } = await ownedDocument();
  const honest = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  expect(
    (await postDocumentSync(owner, created.id, honest.request)).status,
  ).toBe(200);
  const child = await createChildContainer({ parent: root, signer: owner });
  const linkRequest = await buildDocumentLinkRequest({
    child,
    createdDocument: created,
    owner,
    root,
  });
  const linkResponse = await postJson(
    owner.token,
    `/documents/${created.id}/link`,
    linkRequest,
  );
  expect(linkResponse.status).toBe(200);
  const linkedDocument = withDocumentMutationArtifacts(
    linkRequest,
    await linkResponse.json(),
  );
  const rotatedCommitment = await fixtureDocumentContentKeyCommitment(
    created.id,
    2,
  );
  const unlinkRequest = await buildDocumentUnlinkRequest({
    child,
    linkedDocument,
    owner,
    root,
  });
  const unlinkedResponse = await postJson(
    owner.token,
    `/documents/${created.id}/unlink`,
    unlinkRequest,
  );
  expect(unlinkedResponse.status).toBe(200);
  const unlinkedDocument = withDocumentMutationArtifacts(
    unlinkRequest,
    await unlinkedResponse.json(),
  );
  expect(await storedCommitments(created.id)).toEqual([
    {
      contentKeyCommitment: created.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: 1,
    },
    { contentKeyCommitment: rotatedCommitment, contentKeyEpoch: 2 },
  ]);

  // An epoch-2 update still encrypted under the epoch-1 key must be refused.
  const staleKeySync = await createSignedDocumentSyncRequest({
    contentKeyBundle: unlinkedDocument.contentKeyBundle,
    contentKeyCommitment: created.contentKeyBundle.contentKeyCommitment,
    created: unlinkedDocument as unknown as typeof created,
    owner,
    root,
  });
  const refused = await postDocumentSync(
    owner,
    created.id,
    staleKeySync.request,
  );
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe(ENVELOPE_MISMATCH);

  const rotatedKeySync = await createSignedDocumentSyncRequest({
    contentKeyBundle: unlinkedDocument.contentKeyBundle,
    created: unlinkedDocument as unknown as typeof created,
    owner,
    root,
  });
  expect(
    (await postDocumentSync(owner, created.id, rotatedKeySync.request)).status,
  ).toBe(200);
});
