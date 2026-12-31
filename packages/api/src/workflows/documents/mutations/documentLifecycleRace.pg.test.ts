import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { buildDocumentPurgeRequest } from "../../../../test/helpers/documents/documentPurge";
import { expectDocumentRowAbsent } from "../../../../test/helpers/documents/routeFixtures";
import {
  type RaceOutcome,
  settleRaceOutcome,
} from "../../../../test/helpers/documentWorkflows/syncMutationFixtures";
import {
  createDocumentRequest,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../../test/helpers/postgresConcurrency";
import { runCreateDocumentWorkflow } from "./createDocument";
import { lockDocumentLifecycleInTransaction } from "./documentLifecycleLock";
import { runPurgeDocumentWorkflow } from "./purgeDocument";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "purge and replayed create serialize on the terminal document identity",
  async () => {
    const { owner, root } = await registeredRoot();
    const createRequest = await createDocumentRequest({ owner, root });
    const { response: created } = await runCreateDocumentWorkflow(db, {
      fingerprint: owner.fingerprint,
      request: createRequest,
      userId: owner.userId,
    });
    const purgeRequest = await buildDocumentPurgeRequest({
      documentId: created.id,
      documentManifestHash: created.manifestHash,
      owner,
      root,
    });
    const blocker = await holdPostgresLock((tx) =>
      lockDocumentLifecycleInTransaction(tx, created.id),
    );

    let replaySettled = false;
    const purge = runPurgeDocumentWorkflow(db, {
      documentId: created.id,
      fingerprint: owner.fingerprint,
      request: purgeRequest,
      userId: owner.userId,
    });
    let replay: Promise<RaceOutcome<unknown>> | undefined;
    let synchronizationError: unknown;
    try {
      await waitForPostgresLockWait({
        blockerPid: blocker.backendPid,
        queryFragment: "pg_advisory_xact_lock",
      });
      replay = settleRaceOutcome(
        runCreateDocumentWorkflow(db, {
          fingerprint: owner.fingerprint,
          request: createRequest,
          userId: owner.userId,
        }),
        () => {
          replaySettled = true;
        },
      );
      await waitForPostgresLockWait({
        blockerPid: blocker.backendPid,
        minimumWaiters: 2,
        queryFragment: "pg_advisory_xact_lock",
      });
      expect(replaySettled).toBe(false);
    } catch (error) {
      synchronizationError = error;
    } finally {
      await blocker.release();
    }

    const purgeResult = await purge;
    const replayResult = await (replay ?? Promise.reject(synchronizationError));
    if (synchronizationError) throw synchronizationError;

    expect(purgeResult.response.documentId).toBe(created.id);
    expect(replayResult).toMatchObject({
      error: {
        message: "Document was permanently purged",
        status: 409,
      },
      kind: "rejected",
    });
    await expectDocumentRowAbsent(created.id);
  },
  30_000,
);
