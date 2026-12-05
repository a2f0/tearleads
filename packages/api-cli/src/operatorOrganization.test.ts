import { expect, test } from "bun:test";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizations,
  rootAuditEvents,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  designateOperatorOrganization,
  formatDesignationOutcome,
  parseDesignateOperatorOrganizationArgs,
} from "./operatorOrganization";
import {
  insertOrganization,
  insertUser,
  NOW,
  readAudit,
  readBilling,
  readDesignatedId,
  readOpenSeatUserIds,
  withDatabase,
} from "./operatorOrganization.testUtils";

/**
 * `db`, except that inserting root audit rows inside a transaction throws,
 * after every other write of the designation has run.
 */
function withFailingAuditInserts(db: ApiDatabase): ApiDatabase {
  const failInserts = <T extends object>(tx: T): T =>
    new Proxy(tx, {
      get(target, property) {
        if (property === "insert") {
          const insert = Reflect.get(target, property) as (
            table: unknown,
          ) => unknown;
          return (table: unknown) => {
            if (table === rootAuditEvents) {
              throw new Error("audit store unavailable");
            }
            return insert.call(target, table);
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
    expect(await readBilling(db, organizationId)).toMatchObject({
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

test("designation refuses an unknown organization, anyone's personal one, a personal one's replacement, and an unclaimed restore one", async () => {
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

    // Not yet anyone's default, but its owner can make it so by finalizing.
    const replacement = await insertOrganization(db);
    const purged = await insertOrganization(db, {
      billing: { replacementOrganizationId: replacement, status: "purged" },
    });
    await expect(
      designateOperatorOrganization(db, {
        organizationId: replacement,
        replace: false,
      }),
    ).rejects.toThrow(
      `Organization ${replacement} replaces the personal organization ${purged}`,
    );

    // Provisioned for a user's store-subscription restore and not yet claimed.
    const restoreOwner = crypto.randomUUID();
    const restore = await insertOrganization(db, {
      billing: {
        nativeRestoreClaimedAt: null,
        nativeRestoreUserId: restoreOwner,
      },
    });
    await expect(
      designateOperatorOrganization(db, {
        organizationId: restore,
        replace: false,
      }),
    ).rejects.toThrow(
      `Organization ${restore} is an unclaimed native-subscription restore organization for user ${restoreOwner}`,
    );

    expect(await readDesignatedId(db)).toEqual([]);
    expect(await readAudit(db)).toEqual([]);
  });
}, 15_000);

test("a designation whose audit rows cannot be written is rolled back", async () => {
  await withDatabase(async (db) => {
    const first = await insertOrganization(db, {
      adminIds: [crypto.randomUUID()],
    });
    const second = await insertOrganization(db, {
      adminIds: [crypto.randomUUID()],
      memberIds: [crypto.randomUUID()],
    });
    await designateOperatorOrganization(
      db,
      { organizationId: first, replace: false },
      NOW,
    );
    const before = {
      first: await readBilling(db, first),
      firstSeats: await readOpenSeatUserIds(db, first),
      second: await readBilling(db, second),
    };

    await expect(
      designateOperatorOrganization(withFailingAuditInserts(db), {
        organizationId: second,
        replace: true,
      }),
    ).rejects.toThrow("audit store unavailable");
    expect(await readDesignatedId(db)).toEqual([first]);
    expect({
      first: await readBilling(db, first),
      firstSeats: await readOpenSeatUserIds(db, first),
      second: await readBilling(db, second),
    }).toEqual(before);
    expect(before.second?.status).toBe("local");
    expect(await readOpenSeatUserIds(db, second)).toEqual([]);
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
