import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  postContainerDelete,
  signContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import { createOwnedTree } from "../../../test/helpers/containers/ownedContainerTree";
import {
  holdAccessManifestHeadForUpdate,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a deletion signed before a competing move commits is refused as stale",
  async () => {
    const tree = await createOwnedTree(0);
    try {
      const selected = await tree.createChild(tree.rootId);
      const outside = await tree.createChild(tree.rootId);
      const target = await tree.createChild(selected);
      const request = await signContainerDelete(target, tree.owner);
      const lock = await holdAccessManifestHeadForUpdate({
        objectKind: "container",
        objectId: target,
      });
      let moving: ReturnType<typeof tree.move> | undefined;
      let deleting: Promise<Response> | undefined;
      try {
        moving = tree.move(target, outside);
        await waitForPostgresLockWait({
          blockerPid: lock.backendPid,
          queryFragment: "access_manifest_heads",
        });
        deleting = postContainerDelete(target, tree.owner, request);
        await waitForPostgresLockWait({
          blockerPid: lock.backendPid,
          queryFragment: "organization_read_model_heads",
        });
      } finally {
        await lock.release();
        await Promise.all([moving, deleting]);
      }
      expect(await moving).not.toBeNull();
      const refused = await deleting;
      expect(refused?.status).toBe(409);
      expect(await refused?.json()).toMatchObject({
        code: "container_mutation_state_stale",
      });
      expect(
        await db
          .select({ parentId: containers.parentId })
          .from(containers)
          .where(eq(containers.id, target)),
      ).toEqual([{ parentId: outside }]);
    } finally {
      tree.close();
    }
  },
  30_000,
);
