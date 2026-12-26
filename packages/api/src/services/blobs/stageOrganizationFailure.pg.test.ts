import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { createBlobStageOwner } from "../../../test/helpers/blobStageOwner";
import { declaredFirstPart } from "../../../test/helpers/blobStageParts";
import {
  listOrganizationStages,
  wrapRuntimeAbortTracking,
} from "../../../test/helpers/blobs/multipartStageFixtures";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { probeTransactions } from "../../../test/helpers/transactionProgress";
import { initiateMultipartBlobStage } from "./multipartStage";

const postgresTest = test.skipIf(getDefaultApiDatabaseKind() !== "postgres");
const metadata = {
  byteLength: 1,
  firstParts: declaredFirstPart(1),
  sha256: "encrypted-sha256",
};

postgresTest(
  "staging refuses a foreign member before creating an upload",
  async () => {
    const owner = await createBlobStageOwner();
    const foreign = await createBlobStageOwner();
    const runtime = createServiceTestRuntime();
    const tracking = wrapRuntimeAbortTracking(runtime, {
      abortFails: false,
      onCreateMultipartUpload: async () => {},
    });
    await expect(
      initiateMultipartBlobStage(runtime, {
        ...owner,
        ...metadata,
        userId: foreign.userId,
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: "Organization access denied",
    });
    expect(tracking.getUploads()).toBe(0);
    expect(await listOrganizationStages(owner.organizationId)).toEqual([]);
  },
);

for (const abortFails of [false, true]) {
  postgresTest(
    `staging rechecks endpoint availability after upload I/O (abort fails: ${abortFails})`,
    async () => {
      const owner = await createBlobStageOwner();
      const runtime = createServiceTestRuntime();
      const tracking = wrapRuntimeAbortTracking(runtime, {
        abortFails,
        onCreateMultipartUpload: async () => {
          await db
            .update(organizationBilling)
            .set({ status: "deleting" })
            .where(
              eq(organizationBilling.organizationId, owner.organizationId),
            );
        },
      });
      await expect(
        initiateMultipartBlobStage(runtime, { ...owner, ...metadata }),
      ).rejects.toMatchObject({
        status: 409,
        message: "Organization is being purged",
      });
      expect(tracking.getUploads()).toBe(1);
      expect(tracking.getAborts()).toBe(1);
      expect(await listOrganizationStages(owner.organizationId)).toEqual([]);
    },
  );

  postgresTest(
    `staging rolls back a completed insert and preserves its error (abort fails: ${abortFails})`,
    async () => {
      const owner = await createBlobStageOwner();
      const failure = new Error("failure after real stage insert");
      let inserts = 0;
      const observed = probeTransactions(db, {
        after: async (query) => {
          if (query.startsWith('insert into "blob_stages"')) {
            inserts += 1;
            throw failure;
          }
        },
      });
      const runtime = createServiceTestRuntime(observed.database);
      const tracking = wrapRuntimeAbortTracking(runtime, { abortFails });
      await expect(
        initiateMultipartBlobStage(runtime, { ...owner, ...metadata }),
      ).rejects.toBe(failure);
      expect(inserts).toBe(1);
      expect(observed.finished()).toBe(true);
      expect(tracking.getAborts()).toBe(1);
      expect(await listOrganizationStages(owner.organizationId)).toEqual([]);
    },
  );
}
