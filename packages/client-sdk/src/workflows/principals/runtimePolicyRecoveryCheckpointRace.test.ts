import { beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS,
  createAuthorityRecoveryFixture,
  signedAuthorityRecoveryHistory,
} from "../../../test/helpers/data/principalAuthorityRecovery";
import { pinPrincipalPolicyCheckpoint } from "../../../test/helpers/data/principalPolicyCheckpointPins";
import { principalPolicyHead } from "../../../test/helpers/data/principalPolicyFixtures";
import {
  commitProjectionCheckpoints,
  createProjectionCheckpointContext,
} from "../../data/keyingProjectionVerification/checkpoints/checkpointContext";
import { resolveReferencedPrincipalPolicy } from "../../data/keyingProjectionVerification/principalPolicy/resolvedPrincipalPolicy";
import type { PrincipalPolicyResolveRequest } from "../../data/keyingProjectionVerification/types";
import { KeyingCheckpointRepository } from "../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { principalPolicyCheckpoints } from "../../data/sqlite/schema";
import type { ClientSQLiteDatabase } from "../../data/sqlite/sqlitePersistenceRuntime";
import { createExecSql } from "../../data/sqlite/sqlSchema";
import { PrincipalPolicyService } from "./principalPolicyService";

let history: Awaited<ReturnType<typeof signedAuthorityRecoveryHistory>>;
beforeAll(async () => {
  history = await signedAuthorityRecoveryHistory();
}, AUTHORITY_RECOVERY_SETUP_TIMEOUT_MS);

async function fixture(
  kind: "target" | "dependency",
  updateServer = true,
  afterFirstRecovery?: (db: ClientSQLiteDatabase) => Promise<void>,
) {
  const f = await createAuthorityRecoveryFixture(history);
  // Pin reads the checkpoint context issued since the last recovery returned.
  const pinReads: string[] = [];
  const contextExecSql = createExecSql({
    exec: async ({ sql, bind, rowMode }) => {
      if (
        sql.startsWith("select ") &&
        sql.includes('from "principal_policy_checkpoints"')
      )
        pinReads.push(sql);
      return {
        rows: await f.options.execSql(
          sql,
          bind,
          rowMode ? { rowMode } : undefined,
        ),
      };
    },
  });
  const previous = kind === "target" ? history.group : history.admin;
  const advanced = await history.extend(previous, 67);
  const directory = await history.advanceDirectory(history.directory, advanced);
  const incidents: unknown[] = [];
  let resolutions = 0;
  const resolve = new PrincipalPolicyService({
    apiClient: f.apiClient,
    infra: { execSql: f.options.execSql },
    withPrincipalHistoryProtection: (operation) =>
      operation({
        protection: f.options.protection,
        stillCurrent: () => true,
      }),
    resolveTrustedUserIdentity: f.options.resolveTrustedUserIdentity,
    util: {
      reportSecurityIncident: async (error) => {
        incidents.push(error);
      },
    },
  }).createCurrentPolicyResolver();
  if (!resolve) throw new Error("Expected private paged recovery");
  const context = createProjectionCheckpointContext({
    ...f.options,
    execSql: contextExecSql,
  });
  const collect = () =>
    resolveReferencedPrincipalPolicy({
      checkpointContext: context,
      organizationId: history.organizationId,
      principalPolicyCache: new Map(),
      reference: principalPolicyHead(history.created),
      warmReferencedPrincipalPolicies: Object.assign(async () => undefined, {
        resolveReference: async (input: PrincipalPolicyResolveRequest) => {
          resolutions += 1;
          const recovered = await resolve(input);
          if (resolutions === 1) {
            // Another authenticated operation commits between recovery and
            // projection admission. Its signed successor remains available.
            if (updateServer) {
              f.policies.set(advanced.currentState.principalId, advanced);
              f.policies.set(history.organizationId, directory);
            }
            await pinPrincipalPolicyCheckpoint(f.db, {
              principalType: "group",
              principalId: advanced.currentState.principalId,
              version: advanced.currentState.version,
              stateHash: advanced.currentState.stateHash,
              updatedAt: advanced.currentState.createdAt,
              organizationId: history.organizationId,
            });
            await afterFirstRecovery?.(f.db);
          }
          pinReads.length = 0;
          return recovered;
        },
      }),
    });
  return {
    ...f,
    advanced,
    collect,
    context,
    incidents,
    pinReads,
    resolutionCount: () => resolutions,
  };
}

test.each(["target", "dependency"] as const)(
  "projection recovery refreshes a concurrently advanced %s checkpoint",
  async (kind) => {
    const f = await fixture(kind);
    try {
      const recovered = await f.collect();
      expect(recovered?.version).toBe(kind === "target" ? 67 : 66);
      expect(
        f.context.policies.find(
          (policy) =>
            policy.principalId === f.advanced.currentState.principalId,
        )?.stateHash,
      ).toBe(f.advanced.currentState.stateHash);
      await commitProjectionCheckpoints(f.context);
      expect(f.incidents).toEqual([]);
      expect(f.resolutionCount()).toBe(2);
    } finally {
      f.close();
    }
  },
);

test.each(["target", "dependency"] as const)(
  "fresh recovery still refuses server rollback behind the advanced %s pin",
  async (kind) => {
    const f = await fixture(kind, false);
    try {
      await expect(f.collect()).rejects.toMatchObject({ code: "rollback" });
      expect(f.resolutionCount()).toBeLessThanOrEqual(2);
      expect(f.context.policies).toEqual([]);
      expect(
        await new KeyingCheckpointRepository(
          f.options.execSql,
        ).loadPrincipalPolicyCheckpoint(
          "group",
          f.advanced.currentState.principalId,
        ),
      ).toMatchObject({
        version: 67,
        stateHash: f.advanced.currentState.stateHash,
      });
    } finally {
      f.close();
    }
  },
);

test("recovered evidence meets its pins in one read", async () => {
  const f = await fixture("target");
  try {
    await f.collect();
    expect(f.resolutionCount()).toBe(2);
    // The check after the refreshed recovery. It read once per dependency
    // and once for the target.
    expect(f.pinReads).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("one pin read keeps the order in which evidence meets its pins", async () => {
  // The target is checked after its dependencies. Its pin is half-written
  // while a dependency's has advanced: the dependency answers first, so the
  // evidence is refreshed before the half-written pin is ever interpreted.
  const f = await fixture("dependency", true, async (db) => {
    const target = principalPolicyHead(history.created);
    await pinPrincipalPolicyCheckpoint(db, {
      principalType: target.principalType,
      principalId: target.principalId,
      version: target.version,
      stateHash: target.stateHash,
      updatedAt: "2026-11-29T00:00:00.000Z",
      organizationId: history.organizationId,
    });
    await db
      .update(principalPolicyCheckpoints)
      .set({ stateHash: null })
      .where(eq(principalPolicyCheckpoints.principalId, target.principalId))
      .run();
  });
  try {
    await expect(f.collect()).rejects.toMatchObject({ code: "invalid_shape" });
    expect(f.resolutionCount()).toBe(2);
    expect(f.context.policies).toEqual([]);
  } finally {
    f.close();
  }
});
