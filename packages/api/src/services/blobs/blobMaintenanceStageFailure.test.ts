import { expect, test } from "bun:test";
import {
  loadRemainingStageRows,
  runBlobMaintenanceCapturingError,
  seedExpiredBlobStage,
  withMigratedMemoryDatabase,
} from "../../../test/helpers/blobs/maintenanceFixtures";

test("failed expired-stage cleanup fails the maintenance run", async () => {
  await withMigratedMemoryDatabase(async ({ db, runtime: baseRuntime }) => {
    const { stageId } = await seedExpiredBlobStage(baseRuntime);
    const runtime: typeof baseRuntime = {
      ...baseRuntime,
      blobObjectStore: {
        ...baseRuntime.blobObjectStore,
        abortMultipartUpload: async () => {
          throw new Error("Simulated abort failure");
        },
      },
    };

    const maintenanceError = await runBlobMaintenanceCapturingError(runtime, {
      dereferencedBlobs: { blobIds: [] },
      expiredStages: { now: new Date("2000-01-02T00:00:00.000Z") },
    });

    expect(maintenanceError).toBeInstanceOf(AggregateError);
    expect(maintenanceError).toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({
          errors: [
            expect.objectContaining({ message: "Simulated abort failure" }),
          ],
          message: expect.stringMatching(
            /^Expired blob stage cleanup encountered 1 failure\(s\): Simulated abort failure$/,
          ),
        }),
      ]),
      message: "Blob maintenance failed",
    });
    expect(await loadRemainingStageRows(stageId, db)).toEqual([
      { id: stageId },
    ]);
  });
});
