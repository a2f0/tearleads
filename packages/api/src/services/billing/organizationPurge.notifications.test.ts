import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { uploadBlobObject } from "../../../test/helpers/blobs/blobObjectStore";
import {
  insertStagedOrganizationBlob,
  listOrganizationContainerIds,
  markOrganizationDueForPurge,
  registerOrganization,
} from "../../../test/helpers/organizationPurge";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { createSignedMemoryBlobObjectStore as createMemoryBlobObjectStore } from "../../adapters/signedMemoryBlobObjectStore";
import * as background from "../../diagnostics/reportBackgroundFailure";
import { runOrganizationPurgeMaintenance } from "./organizationPurge";

test("a stalled broker cannot block an organization purge or its blob cleanup", async () => {
  const organizationId = await registerOrganization();
  const now = new Date("2099-08-30T12:00:00.000Z");
  await markOrganizationDueForPurge(organizationId, now);
  const { bytes, storageKey } = await insertStagedOrganizationBlob(
    organizationId,
    { bytes: "remote organization bytes" },
  );
  const objectStore = createMemoryBlobObjectStore();
  await uploadBlobObject(objectStore, storageKey, bytes);
  const deletedKeys: string[] = [];
  let publishes = 0;
  const runtime = {
    ...createServiceTestRuntime(db, {
      blobObjectStore: {
        ...objectStore,
        async deleteObject(key) {
          deletedKeys.push(key);
          return objectStore.deleteObject(key);
        },
      },
    }),
    eventPublisher: {
      // Realtime publishes carry no timeout of their own; model a hub that
      // never answers.
      publish: () => {
        publishes += 1;
        return new Promise<void>(() => undefined);
      },
    },
  };
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  const report = spyOn(
    background,
    "reportBackgroundFailure",
  ).mockImplementation(() => undefined);
  try {
    expect(
      await runOrganizationPurgeMaintenance(
        runtime,
        { now, organizationIds: [organizationId] },
        { notificationTimeoutMs: 20 },
      ),
    ).toEqual({ claimed: 1, failed: 0, purged: 1 });
    expect(publishes).toBeGreaterThan(0);
    // One report for the abandoned stage, not one per unanswered publish.
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  } finally {
    report.mockRestore();
    errorSpy.mockRestore();
  }
  expect(deletedKeys).toContain(storageKey);
  expect(await listOrganizationContainerIds(organizationId)).toEqual([]);
});
