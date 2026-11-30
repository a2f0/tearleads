import { expect, test } from "bun:test";
import {
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES } from "@tearleads/validators/util";
import invariant from "invariant";
import { authenticate } from "../../../../test/helpers/authenticate";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "../../../../test/helpers/documentAcknowledgementFixture";
import {
  seedTouchCounts,
  traceDocumentCreate,
  unseededTouchCount,
} from "../../../../test/helpers/documentCreateTouchFixture";
import { peerSpan } from "../../../../test/helpers/documentPeerOwnership";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocumentRequest,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../../test/helpers/registerUser";
import { routeApp } from "../../../routeApp";

const budgetPeer = "4242";

function post(token: string, path: string, body: unknown) {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function counted<T>(work: () => T | Promise<T>) {
  const counter = { statements: 0 };
  const { result, queries } = await traceDocumentCreate(() =>
    withDatabaseStatementCounter(counter, async () => work()),
  );
  return { result, queries, statements: counter.statements };
}

test("document create, sync write, and sync pull stay within their statement budgets", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);

  const createRequest = await createDocumentRequest({ owner, root });
  const create = await counted(() =>
    post(owner.token, "/documents", createRequest),
  );
  expect(create.result.status).toBe(200);
  const createdBody = await create.result.json();
  invariant(isDocumentCreateResponse(createdBody), "expected created document");
  const created = withDocumentMutationArtifacts(createRequest, createdBody);

  expect(await unseededTouchCount(create.queries, created.id)).toBe(1);

  // The measured write is not the document's first, and extends the peer the
  // first claimed, as a device's later writes do.
  const first = await createSignedDocumentSyncRequest({
    created,
    declaredSpan: peerSpan(budgetPeer, 0, 3),
    owner,
    root,
  });
  const second = await createSignedDocumentSyncRequest({
    created,
    declaredSpan: peerSpan(budgetPeer, 3, 6),
    owner,
    root,
  });
  expect(
    (await post(owner.token, `/documents/${created.id}/sync`, first.request))
      .status,
  ).toBe(200);
  const write = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, second.request),
  );
  expect(write.result.status).toBe(200);

  const pull = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, {
      contentKeyEpoch: created.contentKeyEpoch,
      expectedLinkSetManifestHash: created.manifestHash,
      expectedTargetHash: created.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    }),
  );
  expect(pull.result.status).toBe(200);

  // A write that carries its content-key bundle again, as a client holding
  // the bundle may: the store validates it against the latest epoch.
  const carrying = await createSignedDocumentSyncRequest({
    created,
    declaredSpan: peerSpan(budgetPeer, 6, 9),
    includeContentKeyBundle: true,
    owner,
    root,
  });
  const bundleWrite = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, carrying.request),
  );
  expect(bundleWrite.result.status).toBe(200);

  // Guard batching removes three create statements. The ordinary sync write
  // and pull retain their existing ceilings and fresh-resolution paths. The
  // write measured 34 before its peer-ownership read, and 35 before it
  // counted the updates through its pull's bound for the processed cursor; a
  // write that claims a new peer adds one insert. The create measured 28
  // while it read its stored manifest back for the verification marker, and
  // 27 while it re-read its stored head, its absent latest epoch, and the
  // bundle targets it had inserted.
  console.info(
    "locked-head-create-baseline",
    JSON.stringify({
      create: create.statements,
      write: write.statements,
      pull: pull.statements,
      bundleWrite: bundleWrite.statements,
    }),
  );
  expect(create.statements).toBeLessThanOrEqual(
    24 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
  expect(write.statements).toBeLessThanOrEqual(
    36 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
  expect(pull.statements).toBeLessThanOrEqual(
    25 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
  // The bundle-carrying write is measured against its own ceiling, which is
  // its measured count, and not as a relation to the plain write above: they
  // are different requests, and a relation between two counts passes when
  // both move. It reads the latest epoch once: the rotation gate reads it
  // and the bundle store reuses it under the document head lock (32 on
  // PGlite while each read it).
  expect(bundleWrite.statements).toBeLessThanOrEqual(
    31 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 30_000);

test("a rotation baseline write and its pull stay within their statement budgets", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const createResponse = await post(owner.token, "/documents", createRequest);
  expect(createResponse.status).toBe(200);
  const createdBody = await createResponse.json();
  invariant(isDocumentCreateResponse(createdBody), "expected created document");
  const created = withDocumentMutationArtifacts(createRequest, createdBody);

  // A full-history baseline starts from the empty frontier, so it is the
  // document's first write here.
  const { request: baseline } = await createSignedDocumentSyncRequest({
    checkpoint: true,
    created,
    owner,
    root,
  });
  const write = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, baseline),
  );
  expect(write.result.status).toBe(200);
  const pull = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, {
      contentKeyEpoch: created.contentKeyEpoch,
      expectedLinkSetManifestHash: created.manifestHash,
      expectedTargetHash: created.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    }),
  );
  expect(pull.result.status).toBe(200);
  const pulled = await pull.result.json();
  expect(
    pulled.updates.filter(
      (update: { baselineId?: string }) => update.baselineId !== undefined,
    ),
  ).toHaveLength(1);

  // PGlite / SQLite / Postgres: write 50 / 51 / 52 and pull 34 / 35 / 36
  // while a baseline took a second insert into its own table and the pull
  // read that table for checkpoints; 48 / 49 / 50 and 33 / 34 / 35 once the
  // update row carries the baseline's source version vector. Batched history
  // and adjacent reads now use write 38 / 39 and pull 26 / 27 (PGlite /
  // SQLite), plus the Postgres transaction-control allowance. The write
  // measured 36 on PGlite before it read its peers' owners and claimed the
  // baseline's new peer, 38 after, and 39 once it counted the updates
  // through its pull's bound for the processed cursor.
  expect(write.statements).toBeLessThanOrEqual(
    39 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
  expect(pull.statements).toBeLessThanOrEqual(
    26 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 30_000);

test("a seeded document create stays within its statement budget", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const create = await createDocumentRequest({ owner, root });
  // The seed is signed against the create's own manifest and key bundle.
  const planned = {
    accessManifest: { state: create.event },
    contentKeyBundle: create.contentKeyBundle,
    id: String(Reflect.get(create.event, "objectId")),
  } as unknown as CreatedDocumentFixture;
  const { request: seed } = await createSignedDocumentSyncRequest({
    created: planned,
    owner,
    root,
  });
  const [update] = seed.outgoingUpdates;
  invariant(update, "expected a seed update");
  const request: DocumentCreateRequest = {
    ...create,
    initialSync: { outgoingUpdates: [update] },
  };

  const seeded = await counted(() => post(owner.token, "/documents", request));
  expect(seeded.result.status).toBe(200);
  const body = await seeded.result.json();
  invariant(isDocumentCreateResponse(body), "expected seeded document");
  expect(body.id).toBe(planned.id);
  expect(body.manifestHash).toBe(create.expectedManifestHash);
  expect(body.initialSync?.acceptedOutgoingUpdateIds).toEqual([update.id]);
  expect(await seedTouchCounts(seeded.queries, [body.id])).toEqual([1]);
  console.info("locked-head-seeded-create", seeded.statements);
  // Reuse the create frontier, strict targets and stored bundle, not access or
  // signature checks. The public seed already touched its containers once.
  // A new document has no committed peers to read. Measured on PGlite: 37
  // while the create read its stored manifest back for the marker, and 36
  // while it re-read its stored head, latest epoch, and inserted targets.
  expect(seeded.statements).toBeLessThanOrEqual(
    33 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 30_000);

test("a full pull page loads its updates as sets", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const createResponse = await post(owner.token, "/documents", createRequest);
  expect(createResponse.status).toBe(200);
  const createdBody = await createResponse.json();
  invariant(isDocumentCreateResponse(createdBody), "expected created document");
  const created = withDocumentMutationArtifacts(createRequest, createdBody);
  // One more update than a page holds, so the measured page is full.
  for (
    let index = 0;
    index <= MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES;
    index++
  ) {
    const { request } = await createSignedDocumentSyncRequest({
      created,
      owner,
      root,
    });
    expect(
      (await post(owner.token, `/documents/${created.id}/sync`, request))
        .status,
    ).toBe(200);
  }

  const pull = await counted(() =>
    post(owner.token, `/documents/${created.id}/sync`, {
      contentKeyEpoch: created.contentKeyEpoch,
      expectedLinkSetManifestHash: created.manifestHash,
      expectedTargetHash: created.targetHash,
      localVersionVector: null,
      outgoingUpdates: [],
      supportsPullPagination: true,
    }),
  );
  expect(pull.result.status).toBe(200);
  const body = await pull.result.json();
  expect(Reflect.get(body, "updates")).toHaveLength(
    MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
  );
  // Measured with PGlite / SQLite: 232 / 233 while a page loaded each update,
  // its write header, and its checkpoint separately; 44 / 45 once it sized
  // itself from stored byte lengths and loaded each as a set.
  // 41 / 42 (Postgres 43) before the sync unit of the database efficiency
  // audit; 33 / 34 (Postgres 35) after; 32 / 33 (Postgres 34) once
  // checkpoints rode on the update rows. Policy and adjacent-read batching
  // now uses 25 / 26 (PGlite / SQLite), plus the Postgres control statement.
  expect(pull.statements).toBeLessThanOrEqual(
    25 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
}, 60_000);
