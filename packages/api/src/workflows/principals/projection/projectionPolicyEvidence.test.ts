import { expect, spyOn, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { principalStates } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { isAccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { bootstrapRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../../test/helpers/organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../../test/helpers/principalPolicyReadFixtures";
import { recoverRegisteredRootKek } from "../../../../test/helpers/registeredRootKek";
import * as historyReads from "../../../access/read/principalHistoryProgress";
import { memoizedTransactionPrincipalPolicies } from "../../../access/read/principalStateStore";
import { forgetPrincipalTransactionMemo } from "../../../access/write/principalStateStore";
import { resolveContainerReaderKeyingPathWithAccess } from "../../containers/writerProjection";
import * as directories from "./projectionDirectoryBindings";
import { loadProjectionPolicyEvidence } from "./projectionPolicyEvidence";

/** How many stored history entries `work` reads to verify them. */
async function verifiedEntries<T>(work: () => Promise<T>) {
  const reads = spyOn(historyReads, "readPrincipalHistoryEntryBatch");
  try {
    const result = await work();
    return {
      result,
      entries: reads.mock.calls.reduce((sum, [, keys]) => sum + keys.length, 0),
    };
  } finally {
    reads.mockRestore();
  }
}

test("projection evidence rejects foreign manifests and missing group bindings", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  if (!isAccessManifestBundleWireResponse(root.bundle))
    throw new Error("Invalid fixture bundle");
  const input = {
    executor: db,
    scope: {
      organizationId,
      objectKind: "container" as const,
      objectId: root.kekState.containerId,
      userId: owner.userId,
    },
    bundles: [root.bundle],
  };
  await expect(
    loadProjectionPolicyEvidence({
      ...input,
      scope: { ...input.scope, organizationId: crypto.randomUUID() },
    }),
  ).rejects.toMatchObject({
    status: 409,
    message: "Projection policy organization mismatch",
  });
  const original = directories.loadProjectionDirectoryBindings;
  const load = spyOn(
    directories,
    "loadProjectionDirectoryBindings",
  ).mockImplementation(async (request) => {
    const bindings = await original(request);
    bindings.bindingPayloadByGroupState.clear();
    return bindings;
  });
  try {
    await expect(loadProjectionPolicyEvidence(input)).rejects.toMatchObject({
      status: 409,
      message: "Projection group directory binding missing",
    });
  } finally {
    load.mockRestore();
  }
  expect(
    (await loadProjectionPolicyEvidence(input)).groups.length,
  ).toBeGreaterThan(0);
});

test("projection evidence reuses matching policies only within the same transaction and produces identical output", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const rootBundle = root.bundle;
  if (!isAccessManifestBundleWireResponse(rootBundle))
    throw new Error("Invalid fixture bundle");
  const scope = {
    organizationId,
    objectKind: "container" as const,
    objectId: root.kekState.containerId,
    userId: owner.userId,
  };

  // Warm process-local caches so statement comparison isolates selection reuse.
  await loadProjectionPolicyEvidence({
    executor: db,
    scope,
    bundles: [rootBundle],
  });

  const uncachedCounter = { statements: 0 };
  const uncached = await db.transaction((tx) =>
    withDatabaseStatementCounter(uncachedCounter, () =>
      loadProjectionPolicyEvidence({
        executor: tx,
        scope,
        bundles: [rootBundle],
      }),
    ),
  );

  const reusedCounter = { statements: 0 };
  const { result: reused, entries: reusedEntries } = await db.transaction(
    async (tx) => {
      await resolveContainerReaderKeyingPathWithAccess({
        containerId: root.kekState.containerId,
        executor: tx,
        userId: owner.userId,
      });
      return verifiedEntries(() =>
        withDatabaseStatementCounter(reusedCounter, () =>
          loadProjectionPolicyEvidence({
            executor: tx,
            scope,
            bundles: [rootBundle],
          }),
        ),
      );
    },
  );
  expect(reusedCounter.statements).toBeLessThan(uncachedCounter.statements);
  expect(reused).toEqual(uncached);

  // Clearing/invalidating the transaction memo inside the same transaction
  // forces `loadProjectionPolicyEvidence` back through full DB verification.
  await db.transaction(async (tx) => {
    await resolveContainerReaderKeyingPathWithAccess({
      containerId: root.kekState.containerId,
      executor: tx,
      userId: owner.userId,
    });
    expect(memoizedTransactionPrincipalPolicies(tx).length).toBeGreaterThan(0);
    forgetPrincipalTransactionMemo(tx);
    expect(memoizedTransactionPrincipalPolicies(tx)).toEqual([]);
    const { result: afterForget, entries } = await verifiedEntries(() =>
      loadProjectionPolicyEvidence({
        executor: tx,
        scope,
        bundles: [rootBundle],
      }),
    );
    expect(entries).toBeGreaterThan(reusedEntries);
    expect(afterForget).toEqual(uncached);
  });

  // Root-executor calls never share or retain the per-transaction policy memo:
  // tampering a group signature after a root access walk still fails closed.
  await resolveContainerReaderKeyingPathWithAccess({
    containerId: root.kekState.containerId,
    executor: db,
    userId: owner.userId,
  });
  const groupHead = uncached.groups[0]?.head;
  if (!groupHead) throw new Error("Expected group head");
  const [storedRow] = await db
    .select({ signature: principalStates.signature })
    .from(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupHead.principalId),
        eq(principalStates.version, groupHead.version),
      ),
    );
  if (!storedRow) throw new Error("Expected stored group state");
  await db
    .update(principalStates)
    .set({ signature: "AA==" })
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupHead.principalId),
        eq(principalStates.version, groupHead.version),
      ),
    );
  try {
    await expect(
      loadProjectionPolicyEvidence({
        executor: db,
        scope,
        bundles: [rootBundle],
      }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    await db
      .update(principalStates)
      .set({ signature: storedRow.signature })
      .where(
        and(
          eq(principalStates.principalType, "group"),
          eq(principalStates.principalId, groupHead.principalId),
          eq(principalStates.version, groupHead.version),
        ),
      );
  }
});
