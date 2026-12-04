import { expect, test } from "bun:test";
import { deviceSignerName } from "@tearleads/crypto";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { loadVerifiedSessionRoles } from "../../data/persistence/container-contents/verifiedSessionRootPersistence";
import type { ExecSql, ExecSqlClientLike } from "../../data/sqlite/sqlSchema";
import {
  cachedDestinationRole,
  clearSessionRolesForOrganization,
} from "../container-contents/remoteHydration/destination/destinationRoleCache";
import {
  createProvisionedContainerSeeder,
  type ProvisionedContainerSeed,
} from "./provisionedContainerSeeds";

const organizationId = "organization";
const userId = "founder";
const fingerprint = "founder-key";
const database = {} as ExecSqlClientLike;

function seed(input: {
  containerId: string;
  parentContainerId: string | null;
  systemSlot: string | null;
  acknowledged?: string | undefined;
}): ProvisionedContainerSeed {
  const manifestHash = `${input.containerId}-head`;
  return {
    acknowledgedManifestHash: input.acknowledged ?? manifestHash,
    plan: {
      containerId: input.containerId,
      event: { signerKeyFingerprint: fingerprint, signerUserId: userId },
      manifestHash,
      state: {
        containerId: input.containerId,
        epoch: 1,
        metadataDocumentId: `${input.containerId}-metadata`,
        organizationId,
        parentContainerId: input.parentContainerId,
        systemSlot: input.systemSlot,
      },
    },
  };
}

async function provisioned(acknowledgedTrash?: string) {
  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId,
  });
  return [
    seed({ containerId: "root", parentContainerId: null, systemSlot: null }),
    seed({
      containerId: "metadata",
      parentContainerId: null,
      systemSlot: metadataSlot,
    }),
    seed({
      acknowledged: acknowledgedTrash,
      containerId: "trash",
      parentContainerId: "root",
      systemSlot: "trash-slot",
    }),
    seed({
      containerId: "folder",
      parentContainerId: "root",
      systemSlot: null,
    }),
  ];
}

async function seedWith(input: {
  containers: readonly ProvisionedContainerSeed[];
  execSql: ExecSql;
  rootContainerId?: string;
  signingFingerprint?: string;
}): Promise<unknown[]> {
  const errors: unknown[] = [];
  await createProvisionedContainerSeeder({
    execSqlFor: (candidate) => (candidate === database ? input.execSql : null),
    logError: (_message, cause) => errors.push(cause),
    signingFingerprint: () => input.signingFingerprint ?? fingerprint,
  })({
    containers: input.containers,
    database,
    isCurrent: () => true,
    rootContainerId: input.rootContainerId ?? "root",
    userId,
  });
  return errors;
}

function role(execSql: ExecSql, id: string) {
  return cachedDestinationRole(execSql, { id, organizationId });
}

test("provisioning seeds the roles hydration would verify from signed paths", async () => {
  const { execSql, close } = createNativeTestExecSql();
  try {
    expect(
      await seedWith({ containers: await provisioned(), execSql }),
    ).toEqual([]);
    const rootRole = {
      createSignerUserId: userId,
      rootContainerId: "root",
      rootCreateManifestHash: "root-head",
      rootCreateSignerUserId: userId,
      rootMetadataDocumentId: "root-metadata",
    };
    expect(role(execSql, "root")).toEqual({
      ...rootRole,
      metadataDocumentId: "root-metadata",
      parentId: null,
      systemSlot: null,
    });
    expect(role(execSql, "metadata")).toMatchObject({
      parentId: null,
      rootContainerId: "metadata",
      rootCreateManifestHash: "metadata-head",
    });
    expect(role(execSql, "trash")).toEqual({
      ...rootRole,
      metadataDocumentId: "trash-metadata",
      parentId: "root",
      systemSlot: "trash-slot",
    });
    // An ordinary parent edge can move, so it is never seeded.
    expect(role(execSql, "folder")).toBeUndefined();
    // Only the personal root and its direct system child persist to verified_session_roots.
    expect(
      (await loadVerifiedSessionRoles(execSql))
        .map((entry) => entry.containerId)
        .sort(),
    ).toEqual(["root", "trash"]);
  } finally {
    close();
  }
});

test("provisioning durable writes respect reset-epoch fencing and isolate per-entry write errors", async () => {
  const { execSql, close } = createNativeTestExecSql();
  try {
    const containers = await provisioned();
    let inserts = 0;
    const errors: unknown[] = [];
    const flakyExecSql = (async (
      sql: string,
      bind?: Parameters<ExecSql>[1],
      options?: { rowMode?: "object" | "array" },
    ) => {
      if (sql.includes('insert into "verified_session_roots"')) {
        inserts += 1;
        if (inserts === 1) throw new Error("transient first-entry failure");
      }
      return execSql(sql, bind, options);
    }) as ExecSql;
    await createProvisionedContainerSeeder({
      execSqlFor: (candidate) => (candidate === database ? flakyExecSql : null),
      logError: (_message, cause) => errors.push(cause),
      signingFingerprint: () => fingerprint,
    })({
      containers,
      database,
      isCurrent: () => true,
      rootContainerId: "root",
      userId,
    });
    // First entry failed, second eligible entry still persisted.
    expect(errors).toHaveLength(1);
    expect(
      (await loadVerifiedSessionRoles(execSql)).map(
        (entry) => entry.containerId,
      ),
    ).toEqual(["trash"]);

    // A remote reset landing while seeding is in flight fences durable writes.
    const { execSql: fencedSql, close: closeFenced } =
      createNativeTestExecSql();
    try {
      let resetFired = false;
      const racingExecSql = (async (
        sql: string,
        bind?: Parameters<ExecSql>[1],
        options?: { rowMode?: "object" | "array" },
      ) => {
        if (!resetFired && sql.includes("CREATE TABLE IF NOT EXISTS")) {
          resetFired = true;
          clearSessionRolesForOrganization(racingExecSql, organizationId);
        }
        return fencedSql(sql, bind, options);
      }) as ExecSql;
      await seedWith({ containers, execSql: racingExecSql });
      expect(await loadVerifiedSessionRoles(fencedSql)).toEqual([]);
    } finally {
      closeFenced();
    }
  } finally {
    close();
  }
});

test("only the acknowledged session root and its children are seeded under it", async () => {
  const { execSql, close } = createNativeTestExecSql();
  try {
    await seedWith({
      containers: await provisioned(),
      execSql,
      rootContainerId: "another-root",
    });
    expect(role(execSql, "root")).toBeUndefined();
    expect(role(execSql, "trash")).toBeUndefined();
    expect(role(execSql, "metadata")).toBeDefined();
  } finally {
    close();
  }
});

test("a head the response did not acknowledge is left to verification", async () => {
  const { execSql, close } = createNativeTestExecSql();
  try {
    await seedWith({
      containers: await provisioned("other-head"),
      execSql,
    });
    expect(role(execSql, "trash")).toBeUndefined();
    expect(role(execSql, "root")).toBeDefined();
  } finally {
    close();
  }
});

test("another signing identity or a switched database seeds nothing", async () => {
  const { execSql, close } = createNativeTestExecSql();
  const other = createNativeTestExecSql();
  try {
    const containers = await provisioned();
    await seedWith({ containers, execSql, signingFingerprint: "other-key" });
    expect(role(execSql, "root")).toBeUndefined();
    expect(role(execSql, "metadata")).toBeUndefined();
    // The host replaces the database while the seeder derives the slot.
    let reads = 0;
    const errors: unknown[] = [];
    await createProvisionedContainerSeeder({
      execSqlFor: () => (reads++ < 2 ? execSql : other.execSql),
      logError: (_message, cause) => errors.push(cause),
      signingFingerprint: () => fingerprint,
    })({
      containers,
      database,
      isCurrent: () => true,
      rootContainerId: "root",
      userId,
    });
    expect(errors).toEqual([]);
    expect(role(execSql, "root")).toBeUndefined();
    expect(role(other.execSql, "root")).toBeUndefined();
  } finally {
    other.close();
    close();
  }
});

test("device-signed provisioning creates seed destination roles and verified_session_roots when deviceSigningFingerprint matches", async () => {
  const { execSql, close } = createNativeTestExecSql();
  const deviceFingerprint = "device-signing-key";
  const deviceName = deviceSignerName({
    deviceId: "11111111-1111-4111-8111-111111111111",
    stateHash: "a".repeat(64),
  });
  try {
    const deviceContainers = (await provisioned()).map((entry) => ({
      ...entry,
      plan: {
        ...entry.plan,
        event: {
          ...entry.plan.event,
          signerDeviceId: deviceName,
          signerKeyFingerprint: deviceFingerprint,
        },
      },
    }));

    // Without matching deviceSigningFingerprint, device-signed seeds are ignored.
    await createProvisionedContainerSeeder({
      deviceSigningFingerprint: () => "other-device-key",
      execSqlFor: () => execSql,
      logError: () => undefined,
      signingFingerprint: () => fingerprint,
    })({
      containers: deviceContainers,
      database,
      isCurrent: () => true,
      rootContainerId: "root",
      userId,
    });
    expect(role(execSql, "root")).toBeUndefined();
    expect(await loadVerifiedSessionRoles(execSql)).toEqual([]);

    // With matching deviceSigningFingerprint, both role cache and verified_session_roots populate.
    await createProvisionedContainerSeeder({
      deviceSigningFingerprint: () => deviceFingerprint,
      execSqlFor: () => execSql,
      logError: () => undefined,
      signingFingerprint: () => fingerprint,
    })({
      containers: deviceContainers,
      database,
      isCurrent: () => true,
      rootContainerId: "root",
      userId,
    });
    expect(role(execSql, "root")?.rootContainerId).toBe("root");
    expect(role(execSql, "metadata")?.rootContainerId).toBe("metadata");
    const persisted = await loadVerifiedSessionRoles(execSql);
    expect(persisted.map((entry) => entry.containerId)).toContain("root");
  } finally {
    close();
  }
});
