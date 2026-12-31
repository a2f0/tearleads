import { expect, test } from "bun:test";
import {
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { isDocumentCreateResponse } from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES } from "@tearleads/validators/util";
import invariant from "invariant";
import {
  seedTouchCounts,
  traceDocumentCreate,
  unseededTouchCount,
} from "../../../../test/helpers/documentCreateTouchFixture";
import { createSeededDocumentRequest } from "../../../../test/helpers/documents/createDocumentFixtures";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documents/documentAcknowledgementFixture";
import { peerSpan } from "../../../../test/helpers/documents/documentPeerOwnership";
import {
  postDocumentCreate,
  postDocumentRoute,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  createDocumentViaRoute,
  createReadOnlySyncRequest,
  postSignedSyncUpdate,
} from "../../../../test/helpers/documentWorkflows/syncMutationFixtures";
import {
  createDocumentRequest,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";

const budgetPeer = "4242";

function budgetCeiling(pgliteCeiling: number): number {
  return pgliteCeiling + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0);
}

async function counted<T>(work: () => T | Promise<T>) {
  const counter = { statements: 0 };
  const { result, queries } = await traceDocumentCreate(() =>
    withDatabaseStatementCounter(counter, async () => work()),
  );
  return { result, queries, statements: counter.statements };
}

test("document create, sync write, and sync pull stay within their statement budgets", async () => {
  const { owner, root } = await registeredRoot();

  const createRequest = await createDocumentRequest({ owner, root });
  const create = await counted(() =>
    postDocumentCreate(owner.token, createRequest),
  );
  expect(create.result.status).toBe(200);
  const createdBody = await create.result.json();
  invariant(isDocumentCreateResponse(createdBody), "expected created document");
  const created = withDocumentMutationArtifacts(createRequest, createdBody);

  expect(await unseededTouchCount(create.queries, created.id)).toBe(1);

  // The measured write is not the document's first, and extends the peer the
  // first claimed, as a device's later writes do.
  await postSignedSyncUpdate({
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
  const write = await counted(() =>
    postDocumentRoute(owner.token, created.id, "sync", second.request),
  );
  expect(write.result.status).toBe(200);

  const pull = await counted(() =>
    postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      createReadOnlySyncRequest(created),
    ),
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
    postDocumentRoute(owner.token, created.id, "sync", carrying.request),
  );
  expect(bundleWrite.result.status).toBe(200);

  // Guard batching removes three create statements. The ordinary sync write
  // and pull retain their existing ceilings and fresh-resolution paths. The
  // write measured 34 before its peer-ownership read, and 35 before it
  // counted the updates through its pull's bound for the processed cursor; a
  // write that claims a new peer adds one insert. The create measured 28
  // while it read its stored manifest back for the verification marker, and
  // 27 while it re-read its stored head, its absent latest epoch, and the
  // bundle targets it had inserted. PGlite now measures create 24, write 28,
  // pull 22, and the bundle-carrying write 29; Postgres two more each.
  console.info(
    "locked-head-create-baseline",
    JSON.stringify({
      create: create.statements,
      write: write.statements,
      pull: pull.statements,
      bundleWrite: bundleWrite.statements,
    }),
  );
  expect(create.statements).toBeLessThanOrEqual(budgetCeiling(24));
  expect(write.statements).toBeLessThanOrEqual(budgetCeiling(28));
  expect(pull.statements).toBeLessThanOrEqual(budgetCeiling(22));
  // The bundle-carrying write is measured against its own ceiling, which is
  // its measured count, and not as a relation to the plain write above: they
  // are different requests, and a relation between two counts passes when
  // both move. It reads the latest epoch once: the rotation gate reads it
  // and the bundle store reuses it under the document head lock (32 on
  // PGlite while each read it).
  expect(bundleWrite.statements).toBeLessThanOrEqual(budgetCeiling(29));
}, 30_000);

test("a seeded document create stays within its statement budget", async () => {
  const { owner, root } = await registeredRoot();
  const { documentId, request, updateId } = await createSeededDocumentRequest({
    owner,
    root,
  });

  const seeded = await counted(() => postDocumentCreate(owner.token, request));
  expect(seeded.result.status).toBe(200);
  const body = await seeded.result.json();
  invariant(isDocumentCreateResponse(body), "expected seeded document");
  expect(body.id).toBe(documentId);
  expect(body.manifestHash).toBe(request.expectedManifestHash);
  expect(body.initialSync?.acceptedOutgoingUpdateIds).toEqual([updateId]);
  expect(await seedTouchCounts(seeded.queries, [body.id])).toEqual([1]);
  console.info("locked-head-seeded-create", seeded.statements);
  // Reuse the create frontier, strict targets and stored bundle, not access or
  // signature checks. The public seed already touched its containers once.
  // A new document has no committed peers to read. Measured on PGlite: 37
  // while the create read its stored manifest back for the marker, and 36
  // while it re-read its stored head, latest epoch, and inserted targets.
  expect(seeded.statements).toBeLessThanOrEqual(budgetCeiling(33));
}, 30_000);

test("a full pull page loads its updates as sets", async () => {
  const { created, owner, root } = await createDocumentViaRoute();
  // One more update than a page holds, so the measured page is full.
  for (
    let index = 0;
    index <= MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES;
    index++
  ) {
    await postSignedSyncUpdate({ created, owner, root });
  }

  const pull = await counted(() =>
    postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      createReadOnlySyncRequest(created),
    ),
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
  // then used 25 / 26 (PGlite / SQLite), plus the Postgres controls. PGlite
  // now measures 22 and Postgres 24.
  expect(pull.statements).toBeLessThanOrEqual(budgetCeiling(22));
}, 60_000);
