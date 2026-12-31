import { expect, test } from "bun:test";
import {
  db,
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import type {
  BlobAttachmentDetachRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import {
  documentWithRoot,
  stagedBind,
} from "../../../test/helpers/blobs/attachmentDocumentVersionKit";
import {
  bindAttachmentForSession,
  createStagedBindWithSync,
  loadDocumentBindingsAndUpdates,
} from "../../../test/helpers/blobs/bindTestFixtures";
import {
  bindForTest,
  buildDetach,
  detachForTest,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { postJson } from "../../../test/helpers/containers/containerMutationRoutes";
import { planAttachmentDocumentHeadLockRuns } from "../../workflows/blobs/mutations/authorizationLocks";
import { lockSyncDocumentWriteFrontier } from "../../workflows/documents/mutations/syncWriteFrontier";
import { BlobMutationError } from "./blobMutations";

const SESSION_ID = "bind-document-sync-test";

test("a bind commits the document sync it carries after its binding", async () => {
  const fixture = await documentWithRoot();
  const { blobId, request, updateId } = await createStagedBindWithSync(fixture);

  const counter = { statements: 0 };
  const response = await withDatabaseStatementCounter(counter, () =>
    bindAttachmentForSession(fixture.owner, blobId, request, SESSION_ID),
  );

  expect(response.documentSync).toMatchObject({
    acceptedOutgoingUpdateIds: [updateId],
    commitLsnMode: expect.any(String),
  });
  expect(await loadDocumentBindingsAndUpdates(fixture.document.id)).toEqual({
    bindingBlobIds: [blobId],
    updateIds: [updateId],
  });
  console.info("locked-head-bind-carry", counter.statements);
  // One statement is the bind's document-version precondition; two are the
  // carried update's peer-ownership read and claim of its new peer.
  expect(counter.statements).toBeLessThanOrEqual(
    79 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 20_000);

test("a bind without a document sync reports none", async () => {
  const fixture = await documentWithRoot();
  const { blobId, request } = await createStagedBindWithSync(fixture);
  const { documentSync: _omitted, ...plain } = request;

  const counter = { statements: 0 };
  const response = await withDatabaseStatementCounter(counter, () =>
    bindAttachmentForSession(fixture.owner, blobId, plain, SESSION_ID),
  );

  expect(response.documentSync).toBeUndefined();
  expect(await loadDocumentBindingsAndUpdates(fixture.document.id)).toEqual({
    bindingBlobIds: [blobId],
    updateIds: [],
  });
  console.info("locked-head-bind-plain", counter.statements);
  // One statement is the bind's document-version precondition.
  expect(counter.statements).toBeLessThanOrEqual(
    55 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 20_000);

test("a detach ignores a stray documentSync field", async () => {
  const fixture = await documentWithRoot();
  const { binding, blobId, request } = await stagedBind(fixture);
  await bindForTest({ blobId, owner: fixture.owner, request });
  const detach = await buildDetach({ binding, ...fixture });
  // The detach schema keeps unknown fields; only a bind's validated sync may
  // reach the lock plan.
  const stray = {
    ...detach,
    documentSync: { authorizingContainerPathRefs: "x" },
  } as BlobAttachmentDetachRequest;

  await detachForTest({
    binding,
    blobId,
    owner: fixture.owner,
    request: stray,
  });

  const [row] = await db
    .select({ detachedAt: attachmentBindings.detachedAt })
    .from(attachmentBindings)
    .where(eq(attachmentBindings.blobId, blobId));
  expect(row?.detachedAt).toBeInstanceOf(Date);
}, 20_000);

test("a document sync the sync route would refuse fails the whole bind", async () => {
  const fixture = await documentWithRoot();
  const { blobId, request } = await createStagedBindWithSync(fixture);
  const stale = {
    ...request,
    documentSync: {
      ...(request.documentSync as DocumentSyncRequest),
      expectedTargetHash: "0".repeat(64),
    },
  };

  const failure = await bindAttachmentForSession(
    fixture.owner,
    blobId,
    stale,
    SESSION_ID,
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(BlobMutationError);
  expect((failure as BlobMutationError).status).toBe(409);
  // The binding rolls back with the refused update; the client then binds
  // without it and ships the update alone.
  expect(await loadDocumentBindingsAndUpdates(fixture.document.id)).toEqual({
    bindingBlobIds: [],
    updateIds: [],
  });
  const retried = await bindAttachmentForSession(
    fixture.owner,
    blobId,
    { ...request, documentSync: undefined },
    SESSION_ID,
  );
  expect(retried.documentSync).toBeUndefined();
}, 20_000);

test("a document sync naming a malformed container id is a 400", async () => {
  const fixture = await documentWithRoot();
  const { blobId, request } = await createStagedBindWithSync(fixture);
  const sync = request.documentSync as DocumentSyncRequest;

  const failure = await bindAttachmentForSession(
    fixture.owner,
    blobId,
    {
      ...request,
      documentSync: {
        ...sync,
        authorizingContainerPathRefs: [
          [{ containerId: "not-a-uuid", manifestHash: "0".repeat(64) }],
        ],
      },
    },
    SESSION_ID,
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(BlobMutationError);
  expect((failure as BlobMutationError).status).toBe(400);
}, 20_000);

test("a bind locks its own document head FOR UPDATE in sorted position", () => {
  expect(planAttachmentDocumentHeadLockRuns(["c", "a", "b"], "b")).toEqual([
    { mode: "share", objectIds: ["a"] },
    { mode: "update", objectIds: ["b"] },
    { mode: "share", objectIds: ["c"] },
  ]);
  expect(planAttachmentDocumentHeadLockRuns(["b", "a"], undefined)).toEqual([
    { mode: "share", objectIds: ["a", "b"] },
  ]);
});

test("a carried sync refuses a head its carrying transaction did not lock", async () => {
  const fixture = await documentWithRoot();
  const failure = await db
    .transaction((tx) =>
      lockSyncDocumentWriteFrontier({
        authorizingContainerIds: [],
        documentId: fixture.document.id,
        frontier: {
          linkSetManifestHash: fixture.document.accessManifest.manifestHash,
          linkedContainerIds: [fixture.root.kekState.containerId],
        },
        requireHeldHeads: true,
        tx,
      }),
    )
    .catch((error: unknown) => error);

  expect(failure).toMatchObject({ status: 409 });
}, 20_000);

test("the bind route admits only a single-update document sync", async () => {
  const fixture = await documentWithRoot();
  const { blobId, request } = await createStagedBindWithSync(fixture);
  const sync = request.documentSync as DocumentSyncRequest;
  const [update] = sync.outgoingUpdates;
  if (!update) throw new Error("Expected one update");

  const response = await postJson({
    path: `/blobs/${blobId}/attachment-bindings`,
    request: {
      ...request,
      documentSync: {
        ...sync,
        outgoingUpdates: [update, { ...update, id: crypto.randomUUID() }],
      },
    },
    token: fixture.owner.token,
  });

  expect(response.status).toBe(400);
}, 20_000);
