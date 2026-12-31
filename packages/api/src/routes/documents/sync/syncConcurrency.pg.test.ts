import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { documentUpdates } from "@tearleads/api-shared/schema";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { runDirectGrantRosterRemovalRace } from "../../../../test/helpers/containers/containerGrantConcurrency";
import {
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
  lockCurrentDocumentWriteFrontier,
  setupDocumentWithSignedUpdate,
} from "../../../../test/helpers/documents/concurrencyFixtures";
import { postDocumentPurge } from "../../../../test/helpers/documents/documentPurge";
import {
  expectDocumentRowAbsent,
  listStoredDocumentUpdateIds,
  postDocumentRoute,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
  registeredRoot,
  registeredRootDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { lockAccessManifestHeadsForUpdate } from "../../../access/read/accessManifestStore";

// These races only exist on a multi-connection backend: the default pglite
// test database serializes every transaction, so every concurrency finding in
// the #1613 scrub (H2, H3, L2, L7) was invisible to the regular suite. The
// dedicated Postgres lane runs this file against a real server; under pglite
// the tests skip.
const onConcurrencyBackend = getDefaultApiDatabaseKind() === "postgres";

const syncErrorCodes: readonly string[] = Object.values(
  DOCUMENT_SYNC_ERROR_CODES,
);

const RACE_ROUNDS = 4;
const CONCURRENT_SUBMISSIONS = 6;

test.skipIf(!onConcurrencyBackend)(
  "a direct grant cannot commit after a Members policy removes its user",
  runDirectGrantRosterRemovalRace,
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

// H3 regression (#1613, fixed in #1616): a concurrent insert of the same
// update id surfaced the raw unique-violation as an unmapped 500. The fix
// inserts with onConflictDoNothing and byte-compares skipped ids, so identical
// retries settle idempotently and only genuine byte conflicts 409.
test.skipIf(!onConcurrencyBackend)(
  "concurrent identical sync submissions settle without server errors",
  async () => {
    const { owner, root } = await registeredRoot();

    for (let round = 0; round < RACE_ROUNDS; round += 1) {
      const created = await createDocument({ owner, root });
      const { request, updateId } = await createSignedDocumentSyncRequest({
        created,
        owner,
        root,
      });

      const responses = await Promise.all(
        Array.from({ length: CONCURRENT_SUBMISSIONS }, () =>
          postDocumentRoute(owner.token, created.id, "sync", request),
        ),
      );

      for (const response of responses) {
        expect([200, 409]).toContain(response.status);
        if (response.status === 409) {
          const body = (await response.json()) as { code?: string };
          expect(syncErrorCodes).toContain(body.code ?? "");
        }
      }
      expect(responses.some((response) => response.status === 200)).toBe(true);

      const storedUpdates = await db
        .select({ id: documentUpdates.id })
        .from(documentUpdates)
        .where(eq(documentUpdates.id, updateId));
      expect(storedUpdates).toHaveLength(1);
    }
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

test("sync rejects a plaintext hash not committed by signed metadata", async () => {
  const { created, owner, request, update } =
    await setupDocumentWithSignedUpdate();

  const response = await postDocumentRoute(owner.token, created.id, "sync", {
    ...request,
    outgoingUpdates: [{ ...update, plaintextHash: "unsigned-plaintext-hash" }],
  });

  expect(response.status).toBe(400);
  expect(((await response.json()) as { error?: string }).error).toBe(
    "Document update metadata hash mismatch",
  );
});

test("an idempotent retry rejects a changed plaintext hash", async () => {
  const { created, owner, request, update } =
    await setupDocumentWithSignedUpdate();

  const accepted = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    request,
  );
  expect(accepted.status).toBe(200);

  const response = await postDocumentRoute(owner.token, created.id, "sync", {
    ...request,
    outgoingUpdates: [
      { ...update, plaintextHash: "retry-plaintext-hash-conflict" },
    ],
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.updateIdConflict,
    error: "Document update id conflict",
  });
});

// The UUID guard on authorizing refs is code-level, so this pin runs on every
// backend: a malformed container id must 400 before it reaches the uuid-typed
// lock query, where it would surface as an uncaught SQLSTATE 22P02 500.
test("sync rejects a malformed authorizing container id with 400", async () => {
  const { created, owner, request } = await setupDocumentWithSignedUpdate();

  const response = await postDocumentRoute(owner.token, created.id, "sync", {
    ...request,
    authorizingContainerPathRefs: [
      [{ containerId: "not-a-uuid", manifestHash: "manifest-hash" }],
    ],
  });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error?: string }).error).toBe(
    "Document container id is invalid",
  );
});

// L2 regression (#1613): the sync write frontier must pin every authorizing
// ancestor container head, not only the directly linked targets — an
// unlocked ancestor lets a concurrent access mutation (e.g. a root revoke)
// advance that head under an in-flight write it no longer authorizes. The
// stand-in ancestor here is a second root container that is not in the
// document's target set; before the fix the contender acquires its head
// immediately and the blocked assertion fails.
test.skipIf(!onConcurrencyBackend)(
  "sync write frontier blocks head updates on authorizing ancestors",
  async () => {
    const { created, owner } = await registeredRootDocument();
    const ancestor = await bootstrapRoot(owner);

    const held = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();

    const holder = db.transaction(async (tx) => {
      await lockCurrentDocumentWriteFrontier({
        authorizingContainerIds: [ancestor.kekState.containerId],
        documentId: created.id,
        tx,
      });
      held.resolve();
      await hold.promise;
    });

    await held.promise;
    let contenderSettled = false;
    const contender = db
      .transaction(async (tx) => {
        await lockAccessManifestHeadsForUpdate(
          "container",
          [ancestor.kekState.containerId],
          tx,
        );
      })
      .then(() => {
        contenderSettled = true;
      });

    await Bun.sleep(300);
    expect(contenderSettled).toBe(false);

    hold.resolve();
    await holder;
    await contender;
    expect(contenderSettled).toBe(true);
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);

// H2 regression (#1613, fixed in #1616): purge without the manifest-head lock
// could commit a snapshot that missed a concurrently inserted update, leaving
// orphan rows that permanently wedged re-creation. Whichever way the race
// serializes, the document row and every update row must be gone afterwards,
// and neither side may surface a server error (a deadlock's 503 backstop
// fails this too — consistent lock ordering must prevent it).
test.skipIf(!onConcurrencyBackend)(
  "concurrent purge and sync leave no orphan document rows",
  async () => {
    const { owner, root } = await registeredRoot();

    for (let round = 0; round < RACE_ROUNDS; round += 1) {
      const created = await createDocument({ owner, root });
      const { request } = await createSignedDocumentSyncRequest({
        created,
        owner,
        root,
      });

      const [purgeResponse, syncResponse] = await Promise.all([
        postDocumentPurge({
          documentId: created.id,
          documentManifestHash: created.manifestHash,
          owner,
          root,
        }),
        postDocumentRoute(owner.token, created.id, "sync", request),
      ]);

      expect(purgeResponse.status).toBe(200);
      expect(syncResponse.status).toBeLessThan(500);
      if (syncResponse.status === 404) {
        // The only 404 a document route may emit is the positively coded
        // deletion signal that gates the client's destructive local wipe.
        const body = (await syncResponse.json()) as { code?: string };
        expect(body.code).toBe(DOCUMENT_NOT_FOUND_ERROR_CODE);
      }

      await expectDocumentRowAbsent(created.id);
      expect(await listStoredDocumentUpdateIds(created.id)).toEqual([]);
    }
  },
  DOCUMENT_CONCURRENCY_TIMEOUT_MS,
);
