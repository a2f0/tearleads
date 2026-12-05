import { expect, test } from "bun:test";
import {
  type ApiDatabase,
  createDefaultManagedApiDatabase,
} from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  organizationBillingStripeSeats,
  organizationReadModelHeads,
  organizations,
  principalMembershipProjection,
  principalStates,
  rootAuditEvents,
  users,
} from "@tearleads/api-shared/schema";
import { asc, eq } from "drizzle-orm";
import {
  designateOperatorOrganization,
  formatDesignationOutcome,
  parseDesignateOperatorOrganizationArgs,
} from "./operatorOrganization";

const NOW = new Date("2026-12-05T12:00:00.000Z");

async function withDatabase(run: (db: ApiDatabase) => Promise<void>) {
  const managed = createDefaultManagedApiDatabase({ API_DATABASE: "memory" });
  try {
    await managed.migrate();
    await run(managed.db);
  } finally {
    await managed.close();
  }
}

/** Stores a signed Admins state's projection; only its columns matter here. */
async function insertAdminsState(
  db: ApiDatabase,
  adminGroupId: string,
  version: number,
  adminIds: readonly string[],
): Promise<void> {
  const stateHash = `admins-${adminGroupId}-${version}`;
  await db.insert(principalStates).values({
    containerGrants: [],
    encapsulationPublicKey: "a2V5",
    grantCount: 0,
    grantRoot: "root",
    keyEpoch: version,
    keyFingerprint: "fingerprint",
    memberCount: adminIds.length,
    memberEnvelopesRoot: "root",
    membershipMode: "projection",
    membershipRoot: "root",
    payloadCiphertextHash: "hash",
    principalId: adminGroupId,
    principalType: "group",
    projectionRoot: "root",
    signature: "signature",
    signedAt: NOW,
    signerDeviceId: "device",
    signerUserId: crypto.randomUUID(),
    signerUserKeyFingerprint: "fingerprint",
    stateHash,
    version,
  });
  for (const userId of adminIds) {
    await db.insert(principalMembershipProjection).values({
      identityBundleFingerprint: "fingerprint",
      principalId: adminGroupId,
      principalType: "group",
      role: "admin",
      stateHash,
      userId,
    });
  }
}

async function insertOrganization(
  db: ApiDatabase,
  input: {
    /** Administrators at the Admins group's current state. */
    readonly adminIds?: readonly string[];
    readonly billing?: Partial<typeof organizationBilling.$inferInsert>;
    /** Administrators at an earlier state, who are no longer. */
    readonly formerAdminIds?: readonly string[];
  } = {},
): Promise<string> {
  const organizationId = crypto.randomUUID();
  const adminGroupId = crypto.randomUUID();
  await db.insert(organizations).values({
    adminGroupId,
    id: organizationId,
    memberGroupId: crypto.randomUUID(),
    rootContainerId: crypto.randomUUID(),
  });
  await db.insert(organizationReadModelHeads).values({ organizationId });
  await db
    .insert(organizationBilling)
    .values({ organizationId, status: "trialing", ...input.billing });
  const adminIds = input.adminIds ?? [];
  if (input.formerAdminIds) {
    await insertAdminsState(db, adminGroupId, 1, [
      ...adminIds,
      ...input.formerAdminIds,
    ]);
  }
  if (adminIds.length > 0 || input.formerAdminIds) {
    await insertAdminsState(db, adminGroupId, 2, adminIds);
  }
  return organizationId;
}

async function insertUser(
  db: ApiDatabase,
  defaultOrganizationId: string = crypto.randomUUID(),
): Promise<string> {
  const [user] = await db
    .insert(users)
    .values({
      defaultOrganizationId,
      encapsulationKeyFingerprint: crypto.randomUUID(),
      encapsulationPublicKey: "a2V5",
      fingerprint: crypto.randomUUID(),
      signingPublicKey: "a2V5",
    })
    .returning({ id: users.id });
  if (!user) throw new Error("expected inserted user");
  return user.id;
}

function readAudit(db: ApiDatabase) {
  return db
    .select({
      action: rootAuditEvents.action,
      actorUserId: rootAuditEvents.actorUserId,
      targetOrganizationId: rootAuditEvents.targetOrganizationId,
      targetUserId: rootAuditEvents.targetUserId,
    })
    .from(rootAuditEvents)
    .orderBy(asc(rootAuditEvents.action), asc(rootAuditEvents.targetUserId));
}

async function readBilling(db: ApiDatabase, organizationId: string) {
  const [row] = await db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      disabledAt: organizationBilling.disabledAt,
      purgeAfter: organizationBilling.purgeAfter,
      status: organizationBilling.status,
      trialEndsAt: organizationBilling.trialEndsAt,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return row;
}

async function readDesignatedId(db: ApiDatabase) {
  const rows = await db
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization);
  return rows.map((row) => row.organizationId);
}

/** `db`, except that every insert inside a transaction throws. */
function withFailingTransactionInserts(db: ApiDatabase): ApiDatabase {
  const failInserts = <T extends object>(tx: T): T =>
    new Proxy(tx, {
      get(target, property) {
        if (property === "insert") {
          return () => {
            throw new Error("audit store unavailable");
          };
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(db, {
    get(target, property) {
      if (property === "transaction") {
        return (run: (tx: object) => Promise<unknown>) =>
          target.transaction((tx) => run(failInserts(tx)));
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("designation args take one lowercase organization ID and an optional --replace", () => {
  const organizationId = crypto.randomUUID();
  expect(parseDesignateOperatorOrganizationArgs([organizationId])).toEqual({
    organizationId,
    replace: false,
  });
  expect(
    parseDesignateOperatorOrganizationArgs(["--replace", organizationId]),
  ).toEqual({ organizationId, replace: true });
  expect(() => parseDesignateOperatorOrganizationArgs([])).toThrow(
    "An organization ID is required",
  );
  expect(() =>
    parseDesignateOperatorOrganizationArgs([organizationId, "--force"]),
  ).toThrow("Unknown argument: --force");
  expect(() =>
    parseDesignateOperatorOrganizationArgs([organizationId, organizationId]),
  ).toThrow(`Unknown argument: ${organizationId}`);
  for (const malformed of ["not-a-uuid", organizationId.toUpperCase()]) {
    expect(() => parseDesignateOperatorOrganizationArgs([malformed])).toThrow(
      "Expected a lowercase organization UUID",
    );
  }
});

test("designating an organization grants its current administrators root and an entitlement that never lapses", async () => {
  await withDatabase(async (db) => {
    const operatorIds = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const organizationId = await insertOrganization(db, {
      adminIds: operatorIds,
      billing: { trialEndsAt: new Date(NOW.getTime() + 60_000) },
      // Removed from Admins before the designation: no root.
      formerAdminIds: [crypto.randomUUID()],
    });

    const outcome = await designateOperatorOrganization(
      db,
      { organizationId, replace: false },
      NOW,
    );
    expect(outcome).toEqual({
      grantedUserIds: operatorIds,
      kind: "designated",
      organizationId,
      previousOrganizationId: null,
      revokedUserIds: [],
    });
    expect(await readDesignatedId(db)).toEqual([organizationId]);
    expect(await readBilling(db, organizationId)).toEqual({
      currentPeriodEndsAt: null,
      disabledAt: null,
      purgeAfter: null,
      status: "active",
      trialEndsAt: null,
    });
    expect(await readAudit(db)).toEqual([
      ...operatorIds.map((targetUserId) => ({
        action: "root.access.grant" as const,
        actorUserId: null,
        targetOrganizationId: organizationId,
        targetUserId,
      })),
      {
        action: "root.operatorOrganization.designate",
        actorUserId: null,
        targetOrganizationId: organizationId,
        targetUserId: null,
      },
    ]);

    // Designating it again changes and records nothing.
    await expect(
      designateOperatorOrganization(db, { organizationId, replace: false }),
    ).resolves.toEqual({ kind: "unchanged", organizationId });
    expect(await readAudit(db)).toHaveLength(3);
  });
}, 15_000);

test("replacing the operator organization needs --replace and lapses the old one", async () => {
  await withDatabase(async (db) => {
    const [kept, departing, arriving] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    const first = await insertOrganization(db, {
      adminIds: [kept, departing],
    });
    const second = await insertOrganization(db, {
      adminIds: [kept, arriving],
      billing: { status: "local" },
    });
    await designateOperatorOrganization(
      db,
      { organizationId: first, replace: false },
      NOW,
    );

    await expect(
      designateOperatorOrganization(db, {
        organizationId: second,
        replace: false,
      }),
    ).rejects.toThrow(
      `Organization ${first} is the operator organization; pass --replace to designate ${second} instead`,
    );
    expect(await readDesignatedId(db)).toEqual([first]);

    const outcome = await designateOperatorOrganization(
      db,
      { organizationId: second, replace: true },
      NOW,
    );
    expect(outcome).toEqual({
      grantedUserIds: [arriving],
      kind: "designated",
      organizationId: second,
      previousOrganizationId: first,
      revokedUserIds: [departing],
    });
    expect(await readDesignatedId(db)).toEqual([second]);
    expect((await readBilling(db, second))?.status).toBe("active");
    expect(await readBilling(db, first)).toMatchObject({
      disabledAt: NOW,
      purgeAfter: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
      status: "disabled",
    });
    const audit = await readAudit(db);
    expect(audit).toContainEqual({
      action: "root.access.grant",
      actorUserId: null,
      targetOrganizationId: second,
      targetUserId: arriving,
    });
    expect(audit).toContainEqual({
      action: "root.access.revoke",
      actorUserId: null,
      targetOrganizationId: first,
      targetUserId: departing,
    });
    // `kept` held root throughout: no revoke, and only the first grant.
    expect(
      audit.filter((row) => row.targetUserId === kept).map((row) => row.action),
    ).toEqual(["root.access.grant"]);
  });
}, 15_000);

test("designation refuses organizations that cannot carry root", async () => {
  await withDatabase(async (db) => {
    const unknown = crypto.randomUUID();
    await expect(
      designateOperatorOrganization(db, {
        organizationId: unknown,
        replace: false,
      }),
    ).rejects.toThrow(`No organization is registered with ID ${unknown}`);

    const personal = await insertOrganization(db);
    const owner = await insertUser(db, personal);
    await expect(
      designateOperatorOrganization(db, {
        organizationId: personal,
        replace: false,
      }),
    ).rejects.toThrow(
      `Organization ${personal} is the personal organization of user ${owner}`,
    );

    const purged = await insertOrganization(db, {
      billing: { status: "purged" },
    });
    await expect(
      designateOperatorOrganization(db, {
        organizationId: purged,
        replace: false,
      }),
    ).rejects.toThrow(`Organization ${purged} is purged`);

    const subscribed = await insertOrganization(db, {
      billing: { provider: "revenuecat", status: "active" },
    });
    const checkingOut = await insertOrganization(db, {
      billing: { checkoutAttemptExpiresAt: new Date(NOW.getTime() + 60_000) },
    });
    const stripeBound = await insertOrganization(db);
    await db.insert(organizationBillingStripeSeats).values({
      organizationId: stripeBound,
      subscriptionId: "sub_fixture",
    });
    for (const organizationId of [subscribed, checkingOut, stripeBound]) {
      await expect(
        designateOperatorOrganization(
          db,
          { organizationId, replace: false },
          NOW,
        ),
      ).rejects.toThrow(
        `Organization ${organizationId} has a payment provider subscription or checkout`,
      );
    }

    expect(await readDesignatedId(db)).toEqual([]);
    expect(await readAudit(db)).toEqual([]);
  });
}, 15_000);

test("a designation whose audit rows cannot be written is rolled back", async () => {
  await withDatabase(async (db) => {
    const organizationId = await insertOrganization(db, {
      adminIds: [crypto.randomUUID()],
    });

    await expect(
      designateOperatorOrganization(withFailingTransactionInserts(db), {
        organizationId,
        replace: false,
      }),
    ).rejects.toThrow("audit store unavailable");
    expect(await readDesignatedId(db)).toEqual([]);
    expect((await readBilling(db, organizationId))?.status).toBe("trialing");
  });
}, 15_000);

test("the operator organization table admits one row", async () => {
  await withDatabase(async (db) => {
    const first = await insertOrganization(db);
    const second = await insertOrganization(db);
    await db.insert(operatorOrganization).values({ organizationId: first });

    // Query builders are thenables; `rejects` needs a real promise.
    await expect(
      Promise.resolve(
        db.insert(operatorOrganization).values({ organizationId: second }),
      ),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(
        db
          .insert(operatorOrganization)
          .values({ organizationId: second, singleton: false }),
      ),
    ).rejects.toThrow();
    // The designated organization cannot be deleted out from under it.
    await expect(
      Promise.resolve(
        db.delete(organizations).where(eq(organizations.id, first)),
      ),
    ).rejects.toThrow();
    expect(await readDesignatedId(db)).toEqual([first]);
  });
}, 15_000);

test("the outcome names the organization and who gained or lost root", () => {
  const organizationId = crypto.randomUUID();
  const previousOrganizationId = crypto.randomUUID();
  expect(formatDesignationOutcome({ kind: "unchanged", organizationId })).toBe(
    `Organization ${organizationId} was already the operator organization.`,
  );
  expect(
    formatDesignationOutcome({
      grantedUserIds: ["u1", "u2"],
      kind: "designated",
      organizationId,
      previousOrganizationId: null,
      revokedUserIds: [],
    }),
  ).toBe(
    [
      `Organization ${organizationId} is now the operator organization; its administrators hold root.`,
      "Granted root: u1, u2",
    ].join("\n"),
  );
  expect(
    formatDesignationOutcome({
      grantedUserIds: [],
      kind: "designated",
      organizationId,
      previousOrganizationId,
      revokedUserIds: ["u3"],
    }),
  ).toContain("Revoked root: u3");
});
