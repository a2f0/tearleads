import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { accessManifestHeads } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { expectContainerShareLockBlocksUpdate } from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import { registerAndAuthenticateUsers } from "../../../../test/helpers/blobWorkflows/mutationFixtures";
import { gateTransactionExecuteAfterExecution } from "../../../../test/helpers/gateDatabaseExecute";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import { bootstrapRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { listCurrentContainerKekTargetClosureIdsMapped } from "../../../access/read/containerKekTargets";
import { createAttachmentAuthorizationLockPlan } from "./authorization";

async function bootstrapRootAndChild() {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  return { child, owner, root, rootContainerId: root.kekState.containerId };
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "attachment locks block rekey on a key-target ancestor",
  async () => {
    const { child, rootContainerId } = await bootstrapRootAndChild();
    const closureIds = await listCurrentContainerKekTargetClosureIdsMapped(
      [child.containerId],
      db,
      (message) => new Error(message),
    );
    expect(closureIds).toEqual([rootContainerId, child.containerId].sort());
    const lockPlan = createAttachmentAuthorizationLockPlan({
      authorizingContainerIds: [child.containerId],
      containerKekTargetClosureIds: closureIds,
      documentId: crypto.randomUUID(),
      existingBlobTargets: [],
      linkedContainerIds: [child.containerId],
    });

    await expectContainerShareLockBlocksUpdate(
      lockPlan.containerIds,
      rootContainerId,
    );
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "attachment closure rejects an ancestor recreated after a missing-head read",
  async () => {
    const { child, rootContainerId } = await bootstrapRootAndChild();
    const [rootHead] = await db
      .select()
      .from(accessManifestHeads)
      .where(
        and(
          eq(accessManifestHeads.objectKind, "container"),
          eq(accessManifestHeads.objectId, rootContainerId),
        ),
      )
      .limit(1);
    if (!rootHead) {
      throw new Error("Expected root container manifest head");
    }
    await db
      .delete(accessManifestHeads)
      .where(
        and(
          eq(accessManifestHeads.objectKind, "container"),
          eq(accessManifestHeads.objectId, rootContainerId),
        ),
      );

    const closureReadReturned = Promise.withResolvers<void>();
    const releaseClosureRead = Promise.withResolvers<void>();
    const gatedDatabase = gateTransactionExecuteAfterExecution({
      database: db,
      occurrence: 1,
      reached: closureReadReturned.resolve,
      release: releaseClosureRead.promise,
    });
    const closure = gatedDatabase.transaction((tx) =>
      listCurrentContainerKekTargetClosureIdsMapped(
        [child.containerId],
        tx,
        (message) => new Error(message),
      ),
    );

    try {
      await closureReadReturned.promise;
      await db.insert(accessManifestHeads).values(rootHead);
      releaseClosureRead.resolve();

      await expect(closure).rejects.toThrow(
        "Container KEK parent target is missing",
      );
    } finally {
      releaseClosureRead.resolve();
      await closure.catch(() => undefined);
    }
  },
  30_000,
);
