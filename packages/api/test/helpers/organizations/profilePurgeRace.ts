import { expect } from "bun:test";
import { type DatabaseTransaction, db } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { runPurgeDocumentWorkflow } from "../../../src/workflows/documents/mutations/purgeDocument";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../../src/workflows/organizations/readModel/readModelChanges";
import { buildDocumentPurgeRequest } from "../documents/documentPurge";
import { createDocument } from "../keyingWriterProjectionKit";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../postgresConcurrency";
import {
  createProfileRaceBaseFixture,
  expectBindRejectedBehindDocumentMutation,
  type ProfileContainerStamper,
  type ProfileRaceIds,
  type ProfileRaceTarget,
  registerProfileRacePair,
  settle,
} from "./profileRace";

// A bound profile document cannot be purged, so its id cannot be recreated
// elsewhere while bound. Organization and roster profiles share the race: the
// bind and the purge serialize on the organization read-model head.

async function createProfilePurgeRaceFixture(
  stampRoot: ProfileContainerStamper,
) {
  const { organizationId, owner, root } =
    await createProfileRaceBaseFixture(stampRoot);
  const profile = await createDocument({ owner, root });
  const purgeRequest = await buildDocumentPurgeRequest({
    documentId: profile.id,
    documentManifestHash: profile.manifestHash,
    owner,
    root,
  });
  return { organizationId, owner, profile, purgeRequest };
}

type ProfilePurgeRaceFixture = Awaited<
  ReturnType<typeof createProfilePurgeRaceFixture>
>;

function runPurge(fixture: ProfilePurgeRaceFixture) {
  return runPurgeDocumentWorkflow(db, {
    documentId: fixture.profile.id,
    fingerprint: fixture.owner.fingerprint,
    request: fixture.purgeRequest,
    userId: fixture.owner.userId,
  });
}

async function expectPurgeRejectedBehindBinding(
  fixture: ProfilePurgeRaceFixture,
  input: {
    readonly bind: (tx: DatabaseTransaction) => Promise<unknown>;
    readonly expectedMessage: string;
  },
): Promise<void> {
  const bindingLock = await holdPostgresLock(async (tx) => {
    expect(
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        tx,
        fixture.organizationId,
      ),
    ).toBe(true);
    await input.bind(tx);
  });

  const purge = settle(runPurge(fixture));
  let synchronizationError: unknown;
  try {
    await waitForPostgresLockWait({
      blockerPid: bindingLock.backendPid,
      queryFragment: "organization_read_model_heads",
    });
  } catch (error) {
    synchronizationError = error;
  } finally {
    await bindingLock.release();
  }
  const purgeResult = await purge;
  if (synchronizationError) {
    throw synchronizationError;
  }
  expect(purgeResult).toMatchObject({
    error: { message: input.expectedMessage, status: 409 },
    kind: "rejected",
  });
  const [document] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, fixture.profile.id));
  expect(document?.id).toBe(fixture.profile.id);
}

/**
 * Registers the twin Postgres concurrency tests proving a profile binding and
 * a document purge serialize on the organization read-model head.
 */
export function defineProfilePurgeRaceTests(spec: {
  readonly bindBehindPurgeTestName: string;
  readonly bindInTx: (
    tx: DatabaseTransaction,
    fixture: ProfileRaceIds,
  ) => Promise<unknown>;
  readonly expectedMessage: string;
  readonly purgeBehindBindTestName: string;
  readonly target: ProfileRaceTarget;
}): void {
  registerProfileRacePair(
    () => createProfilePurgeRaceFixture(spec.target.stampRoot),
    [
      {
        name: spec.purgeBehindBindTestName,
        run: (fixture) =>
          expectPurgeRejectedBehindBinding(fixture, {
            bind: (tx) => spec.bindInTx(tx, fixture),
            expectedMessage: spec.expectedMessage,
          }),
      },
      {
        name: spec.bindBehindPurgeTestName,
        run: async (fixture) => {
          const purgeResult = await expectBindRejectedBehindDocumentMutation(
            fixture.profile.id,
            () => runPurge(fixture),
            () => spec.target.runBind(fixture),
          );
          expect(purgeResult.response.documentId).toBe(fixture.profile.id);
          expect(await spec.target.readProfileDocumentId(fixture)).toBeNull();
        },
      },
    ],
  );
}
