import { expect, spyOn, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { commitUserDeviceState } from "../../../test/helpers/api";
import { authorDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { loadOrganizationReadModelSnapshot } from "../../../test/helpers/organizations/organizationReadModel";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { lockUserDeviceChainsShared } from "../../access/read/userDeviceHeads";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../workflows/organizations/readModel/readModelChanges";

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "a busy organization neither blocks a device removal nor deadlocks with it",
  async () => {
    const user = createTestUser();
    const organizationId = await registerAndAuthenticateWithOrganization(user);
    const { bundle } = await authorDeviceChange(user, {
      removeDeviceId: user.device.deviceId,
      signedAt: "2026-04-08T00:00:00.000Z",
    });
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    let goOn = (_lockChain: boolean): void => undefined;
    const removalWaits = new Promise<boolean>((resolve) => {
      goOn = resolve;
    });
    let chainLocked: Promise<void> = Promise.resolve();
    // An organization change locks the head first and a member's chain later.
    const change = await holdPostgresLock(async (tx) => {
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        tx,
        organizationId,
      );
      chainLocked = removalWaits.then(async (lockChain) => {
        if (lockChain) await lockUserDeviceChainsShared(tx, [user.userId]);
      });
    });
    const commit = commitUserDeviceState(bundle, user.token);
    try {
      await waitForPostgresLockWait({
        blockerPid: change.backendPid,
        queryFragment: "organization_read_model_heads",
      });
      goOn(true);
      await chainLocked;
      // The change still holds the head: the removal answers without it.
      expect((await commit).status).toBe(200);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      // Without effect after the call above; a failed wait takes no more locks.
      goOn(false);
      await change.release();
      await Promise.allSettled([commit]);
      logged.mockRestore();
    }
    const { lanes } = await loadOrganizationReadModelSnapshot(
      user,
      organizationId,
    );
    expect(lanes.directory.users[0]?.userKeyEpoch).toBe(2);
  },
  30_000,
);
