import { expect, spyOn, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { principalStates } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { isAccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import { resolveContainerReaderKeyingPathWithPolicies } from "../containers/writerProjection";
import * as directories from "./projectionDirectoryBindings";
import {
  ExecutorVerifiedPrincipalPolicies,
  loadProjectionPolicyEvidence,
} from "./projectionPolicyEvidence";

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

test("projection evidence reuses matching live policies and rejects superseded or forged policies", async () => {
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

  const { verifiedPolicies } =
    await resolveContainerReaderKeyingPathWithPolicies({
      containerId: root.kekState.containerId,
      executor: db,
      userId: owner.userId,
    });
  const scope = {
    organizationId,
    objectKind: "container" as const,
    objectId: root.kekState.containerId,
    userId: owner.userId,
  };

  const uncachedCounter = { statements: 0 };
  const uncached = await withDatabaseStatementCounter(uncachedCounter, () =>
    loadProjectionPolicyEvidence({
      executor: db,
      scope,
      bundles: [rootBundle],
    }),
  );
  const reusedCounter = { statements: 0 };
  const reused = await withDatabaseStatementCounter(reusedCounter, () =>
    loadProjectionPolicyEvidence({
      executor: db,
      scope,
      bundles: [rootBundle],
      verifiedPolicies,
    }),
  );
  expect(reusedCounter.statements).toBeLessThan(uncachedCounter.statements);
  expect(reused.groups.map((g) => g.head)).toEqual(
    uncached.groups.map((g) => g.head),
  );

  // Tamper the stored group policy signature in DB, and pass either a witness
  // minted on a different executor or a superseded policy carrying retainedHistory:
  // neither may bypass DB verification for that group.
  const groupPolicy = verifiedPolicies.policies.find(
    (policy) => policy.principalType === "group",
  );
  if (!groupPolicy) throw new Error("Expected a group policy");

  const [storedRow] = await db
    .select({ signature: principalStates.signature })
    .from(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupPolicy.principalId),
        eq(principalStates.version, groupPolicy.version),
      ),
    );
  if (!storedRow) throw new Error("Expected stored group state");

  await db
    .update(principalStates)
    .set({ signature: "AA==" })
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupPolicy.principalId),
        eq(principalStates.version, groupPolicy.version),
      ),
    );
  try {
    const supersededPolicy = {
      ...groupPolicy,
      version: groupPolicy.version + 1,
      stateHash: `superseded-${groupPolicy.stateHash}`,
      state: {
        ...groupPolicy.state,
        version: groupPolicy.version + 1,
        stateHash: `superseded-${groupPolicy.stateHash}`,
      },
      retainedHistory: [
        { state: groupPolicy.state, projection: [], grants: [] },
      ],
    };
    await expect(
      db.transaction((tx) =>
        loadProjectionPolicyEvidence({
          executor: tx,
          scope,
          bundles: [rootBundle],
          verifiedPolicies,
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      loadProjectionPolicyEvidence({
        executor: db,
        scope,
        bundles: [rootBundle],
        verifiedPolicies:
          ExecutorVerifiedPrincipalPolicies.fromAccessVerification(db, [
            supersededPolicy,
          ]),
      }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    await db
      .update(principalStates)
      .set({ signature: storedRow.signature })
      .where(
        and(
          eq(principalStates.principalType, "group"),
          eq(principalStates.principalId, groupPolicy.principalId),
          eq(principalStates.version, groupPolicy.version),
        ),
      );
  }
});
