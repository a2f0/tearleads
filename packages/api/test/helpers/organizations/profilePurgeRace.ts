import { expect, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  getDefaultApiDatabaseKind,
} from "@tearleads/api-shared/postgres";
import {
  containers,
  documents,
  organizationRosterEntries,
  organizations,
} from "@tearleads/api-shared/schema";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import { and, eq } from "drizzle-orm";
import { runPurgeDocumentWorkflow } from "../../../src/workflows/documents/mutations/purgeDocument";
import { runUpdateOrganizationProfileWorkflow } from "../../../src/workflows/organizations/profiles/profileMutation";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../../src/workflows/organizations/readModel/readModelChanges";
import { runUpdateOrganizationRosterEntryWorkflow } from "../../../src/workflows/organizations/rosterMutation";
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

export type ProfileContainerStamper = (input: {
  readonly organizationId: string;
  readonly rootContainerId: string;
}) => Promise<void>;

export interface ProfileRaceIds {
  readonly organizationId: string;
  readonly owner: { readonly userId: string };
  readonly profile: { readonly id: string };
}

export interface ProfileRaceTarget {
  readonly readProfileDocumentId: (
    fixture: ProfileRaceIds,
  ) => Promise<string | null>;
  readonly runBind: (fixture: ProfileRaceIds) => Promise<unknown>;
  readonly stampRoot: ProfileContainerStamper;
}

export function ownerRosterEntryFilter(fixture: ProfileRaceIds) {
  return and(
    eq(organizationRosterEntries.organizationId, fixture.organizationId),
    eq(organizationRosterEntries.userId, fixture.owner.userId),
  );
}

async function stampOrganizationMetadataContainerSlot(input: {
  readonly organizationId: string;
  readonly rootContainerId: string;
}): Promise<void> {
  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: input.organizationId,
  });
  // The fixture root stands in for the organization metadata container; the
  // registered one moves to an unused slot, since each slot is unique.
  await db
    .update(containers)
    .set({ systemSlot: `retired-${metadataSlot}` })
    .where(eq(containers.systemSlot, metadataSlot));
  await db
    .update(containers)
    .set({ systemSlot: metadataSlot })
    .where(eq(containers.id, input.rootContainerId));
}

async function stampRosterProfileContainerSlot(input: {
  readonly organizationId: string;
  readonly rootContainerId: string;
}): Promise<void> {
  await db
    .update(containers)
    .set({
      systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
        organizationId: input.organizationId,
      }),
    })
    .where(eq(containers.id, input.rootContainerId));
}

export const organizationProfileRaceTarget: ProfileRaceTarget = {
  readProfileDocumentId: async (fixture) => {
    const [organization] = await db
      .select({ profileDocumentId: organizations.profileDocumentId })
      .from(organizations)
      .where(eq(organizations.id, fixture.organizationId));
    return organization?.profileDocumentId ?? null;
  },
  runBind: (fixture) =>
    runUpdateOrganizationProfileWorkflow(
      db,
      fixture.organizationId,
      fixture.owner.userId,
      { profileDocumentId: fixture.profile.id },
    ),
  stampRoot: stampOrganizationMetadataContainerSlot,
};

export const rosterProfileRaceTarget: ProfileRaceTarget = {
  readProfileDocumentId: async (fixture) => {
    const [binding] = await db
      .select({
        profileDocumentId: organizationRosterEntries.profileDocumentId,
      })
      .from(organizationRosterEntries)
      .where(ownerRosterEntryFilter(fixture));
    return binding?.profileDocumentId ?? null;
  },
  runBind: (fixture) =>
    runUpdateOrganizationRosterEntryWorkflow(
      db,
      fixture.organizationId,
      fixture.owner.userId,
      fixture.owner.userId,
      { profileDocumentId: fixture.profile.id },
    ),
  stampRoot: stampRosterProfileContainerSlot,
};

export async function createProfileRaceBaseFixture(
  stampRoot: ProfileContainerStamper,
) {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  await stampRoot({
    organizationId,
    rootContainerId: root.kekState.containerId,
  });
  return { organizationId, owner, root };
}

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

export function settle<T>(promise: Promise<T>) {
  return promise.then(
    () => ({ kind: "fulfilled" as const }),
    (error: unknown) => ({ error, kind: "rejected" as const }),
  );
}

/**
 * Holds `documentId`'s manifest head until `runMutation` waits on it, then
 * starts `runBind` behind the organization read-model head lock, verifies the
 * bind rejects with 400, and returns the winning mutation result.
 */
export async function expectBindRejectedBehindDocumentMutation<TMutation>(
  documentId: string,
  runMutation: () => Promise<TMutation>,
  runBind: () => Promise<unknown>,
): Promise<TMutation> {
  const documentLock = await holdAccessManifestHeadForUpdate({
    objectId: documentId,
    objectKind: "document",
  });

  const mutation = runMutation();
  let binding: Promise<unknown> | undefined;
  let synchronizationError: unknown;
  try {
    await waitForPostgresLockWait({
      blockerPid: documentLock.backendPid,
      queryFragment: "access_manifest_heads",
    });
    binding = runBind();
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
  const mutationResult = await mutation;
  if (synchronizationError) {
    throw synchronizationError;
  }
  expect(bindResult).toMatchObject({
    error: { status: 400 },
    kind: "rejected",
  });
  return mutationResult;
}

export function registerProfileRacePair<TFixture>(
  createFixture: () => Promise<TFixture>,
  cases: readonly {
    readonly name: string;
    readonly run: (fixture: TFixture) => Promise<void>;
  }[],
): void {
  for (const { name, run } of cases) {
    test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
      name,
      async () => run(await createFixture()),
      30_000,
    );
  }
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
