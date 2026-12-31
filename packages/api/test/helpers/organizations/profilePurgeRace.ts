import { expect } from "bun:test";
import { type DatabaseTransaction, db } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { runPurgeDocumentWorkflow } from "../../../src/workflows/documents/mutations/purgeDocument";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../../src/workflows/organizations/readModel/readModelChanges";
import { buildDocumentPurgeRequest } from "../documents/documentPurge";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
} from "../keyingWriterProjectionKit";
import {
  holdAccessManifestHeadForUpdate,
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../postgresConcurrency";
import { registeredUser } from "../registerUser";

// A bound profile document cannot be purged, so its id cannot be recreated
// elsewhere while bound. Organization and roster profiles share the race: the
// bind and the purge serialize on the organization read-model head.

/**
 * An owner's profile document and a signed purge of it, under a root that
 * `stampRoot` makes stand in for the profile's system container.
 */
export async function createProfilePurgeRaceFixture(
  stampRoot: (input: {
    readonly organizationId: string;
    readonly rootContainerId: string;
  }) => Promise<void>,
) {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  await stampRoot({
    organizationId,
    rootContainerId: root.kekState.containerId,
  });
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

function settle<T>(promise: Promise<T>) {
  return promise.then(
    () => ({ kind: "fulfilled" as const }),
    (error: unknown) => ({ error, kind: "rejected" as const }),
  );
}

/**
 * Runs the purge while a transaction that owns the organization read-model
 * head writes the binding, and settles the purge once that commits.
 */
export async function purgeBehindBinding(
  fixture: ProfilePurgeRaceFixture,
  bind: (tx: DatabaseTransaction) => Promise<unknown>,
) {
  const bindingLock = await holdPostgresLock(async (tx) => {
    expect(
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        tx,
        fixture.organizationId,
      ),
    ).toBe(true);
    await bind(tx);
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
  return purgeResult;
}

/**
 * Holds the profile document's head until the purge waits on it, then starts
 * `bind`, which waits on the organization read-model head the purge owns.
 */
export async function bindBehindPurge(
  fixture: ProfilePurgeRaceFixture,
  bind: () => Promise<unknown>,
) {
  const documentLock = await holdAccessManifestHeadForUpdate({
    objectId: fixture.profile.id,
    objectKind: "document",
  });

  const purge = runPurge(fixture);
  let binding: Promise<unknown> | undefined;
  let synchronizationError: unknown;
  try {
    await waitForPostgresLockWait({
      blockerPid: documentLock.backendPid,
      queryFragment: "access_manifest_heads",
    });
    binding = bind();
    await waitForPostgresLockWait({
      blockerPid: documentLock.backendPid,
      queryFragment: "organization_read_model_heads",
    });
  } catch (error) {
    synchronizationError = error;
  } finally {
    await documentLock.release();
  }
  const bindResult = await settle(
    binding ?? Promise.reject(synchronizationError),
  );
  const purgeResult = await purge;
  if (synchronizationError) {
    throw synchronizationError;
  }
  return { bindResult, purgeResult };
}

export async function expectProfileDocumentKept(
  fixture: ProfilePurgeRaceFixture,
): Promise<void> {
  const [document] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, fixture.profile.id));
  expect(document?.id).toBe(fixture.profile.id);
}
