import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationReadModelHeads,
  organizationRosterEntries,
  organizations,
  userDeviceStates,
  users,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  generateUserDeviceKeys,
  signOrganizationLeaveRequest,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { and, asc, eq } from "drizzle-orm";
import invariant from "invariant";
import { commitUserDeviceState } from "../../../test/helpers/api";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api/submitCreateOrganization";
import {
  createSharedOrganizationForAccountDeletion,
  readUserDeletedAt,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { authorDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";
import {
  lockSigningKeyClaims,
  lockUserDeviceChain,
} from "../../workflows/auth/userDevices/store";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../workflows/organizations/readModel/readModelChanges";

const isPostgres = getDefaultApiDatabaseKind() === "postgres";
const concurrencyTimeoutMs = 30_000;

async function expectScrubbedDeviceStates(
  userId: string,
  expectedVersions: readonly number[],
): Promise<void> {
  const states = await db
    .select({
      keyEnvelopes: userDeviceStates.keyEnvelopes,
      sealedUserKeyring: userDeviceStates.sealedUserKeyring,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, userId))
    .orderBy(asc(userDeviceStates.version));
  expect(states.map((row) => row.version)).toEqual([...expectedVersions]);
  for (const state of states) {
    expect(state.keyEnvelopes).toBeNull();
    expect(state.sealedUserKeyring).toBeNull();
  }
}

async function runQueuedBehindLock(input: {
  readonly acquire: Parameters<typeof holdPostgresLock>[0];
  readonly first: () => Promise<Response>;
  readonly queryFragment: string;
  readonly second: () => Promise<Response>;
  readonly sequentialWait?: boolean;
}): Promise<readonly [Response, Response]> {
  const gate = await holdPostgresLock(input.acquire);
  let firstPromise: Promise<Response> | undefined;
  let secondPromise: Promise<Response> | undefined;
  let syncError: unknown;
  try {
    firstPromise = input.first();
    if (input.sequentialWait) {
      await waitForPostgresLockWait({
        blockerPid: gate.backendPid,
        minimumWaiters: 1,
        queryFragment: input.queryFragment,
      });
    }
    secondPromise = input.second();
    await waitForPostgresLockWait({
      blockerPid: gate.backendPid,
      minimumWaiters: 2,
      queryFragment: input.queryFragment,
    });
  } catch (error) {
    syncError = error;
  } finally {
    await gate.release();
  }
  if (!firstPromise || !secondPromise) throw syncError;
  const responses = await Promise.all([firstPromise, secondPromise]);
  if (syncError) throw syncError;
  return responses;
}

async function readDirectoryCursor(organizationId: string): Promise<bigint> {
  const [head] = await db
    .select({ directoryCursor: organizationReadModelHeads.directoryCursor })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, organizationId))
    .limit(1);
  invariant(head, "expected organization read-model head");
  return head.directoryCursor;
}

async function buildSignedLeaveRequest(
  member: TestUser,
  organizationId: string,
) {
  const [org] = await db
    .select({ memberGroupId: organizations.memberGroupId })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  invariant(org, "expected organization");
  const { state } = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    org.memberGroupId,
  );
  return signOrganizationLeaveRequest(
    {
      membersHead: {
        keyEpoch: state.keyEpoch,
        keyFingerprint: state.keyFingerprint,
        principalId: state.principalId,
        stateHash: state.stateHash,
        version: state.version,
      },
      organizationId,
      requestedAt: new Date().toISOString(),
      signerDeviceId: "root",
      signerKeyFingerprint: member.fingerprint,
      userId: member.userId,
    },
    member.signing,
  );
}

// Reproduces the exact FK deadlock hazard between account deletion and device
// chain commits: device commit holds `lockUserDeviceChain` and waits on
// `lockSigningKeyClaims`, deletion acquires `users FOR NO KEY UPDATE` and waits
// on `lockUserDeviceChain`, then device commit inserts into `user_device_states`
// (taking `FOR KEY SHARE` on `users.id`). `FOR UPDATE` deadlocks with 40P01;
// `FOR NO KEY UPDATE` lets both finish and scrubs the newly inserted row.
test.skipIf(!isPostgres)(
  "account deletion waiting on device-chain lock does not deadlock on users FK check and scrubs committed envelopes",
  async () => {
    const user = createTestUser();
    await registerAndAuthenticateWithOrganization(user);
    const secondaryDevice = generateUserDeviceKeys();
    const deviceFingerprint = await toFingerprint(
      secondaryDevice.signingKeyPair.signingPublicKey,
    );
    const authored = await authorDeviceChange(user, {
      add: secondaryDevice,
      signedAt: "2026-06-01T00:00:00.000Z",
    });

    const [deviceRes, deleteRes] = await runQueuedBehindLock({
      acquire: (tx) => lockSigningKeyClaims(tx, [deviceFingerprint]),
      first: () => commitUserDeviceState(authored.bundle, user.token),
      queryFragment: "pg_advisory_xact_lock",
      second: () => submitDeleteAccount(user.token, {}),
      sequentialWait: true,
    });
    expect(deviceRes.status).toBe(200);
    expect(deleteRes.status).toBe(200);
    expect(await readUserDeletedAt(user.userId)).not.toBeNull();
    await expectScrubbedDeviceStates(user.userId, [1, 2]);
  },
  concurrencyTimeoutMs,
);

test.skipIf(!isPostgres)(
  "concurrent account deletion and device-chain commit serialize without deadlock or unscrubbed envelopes",
  async () => {
    const user = createTestUser();
    await registerAndAuthenticateWithOrganization(user);
    const authored = await authorDeviceChange(user, {
      add: generateUserDeviceKeys(),
      signedAt: "2026-06-01T00:01:00.000Z",
    });

    const [deleteRes, deviceRes] = await runQueuedBehindLock({
      acquire: (tx) => lockUserDeviceChain(tx, user.userId),
      first: () => submitDeleteAccount(user.token, {}),
      queryFragment: "pg_advisory_xact_lock",
      second: () => commitUserDeviceState(authored.bundle, user.token),
    });
    expect(deleteRes.status).toBe(200);
    expect([200, 403]).toContain(deviceRes.status);
    if (deviceRes.status === 403) {
      expect(await deviceRes.json()).toMatchObject({
        code: "user_device_state_unauthorized",
      });
    }
    expect(await readUserDeletedAt(user.userId)).not.toBeNull();
    await expectScrubbedDeviceStates(
      user.userId,
      deviceRes.status === 200 ? [1, 2] : [1],
    );
  },
  concurrencyTimeoutMs,
);

test.skipIf(!isPostgres)(
  "concurrent account deletion and organization creation serialize without deadlock or orphaned org",
  async () => {
    const user = createTestUser();
    await registerAndAuthenticateWithOrganization(user);
    const newOrgId = crypto.randomUUID();
    const createBody = await createOrganizationRequestBody(user, {
      organizationId: newOrgId,
    });

    const [deleteRes, createOrgRes] = await runQueuedBehindLock({
      acquire: async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, user.userId))
          .for("no key update");
      },
      first: () => submitDeleteAccount(user.token, {}),
      queryFragment: "users",
      second: () => submitCreateOrganization(user, createBody),
    });
    expect(deleteRes.status).toBe(200);
    expect([200, 403]).toContain(createOrgRes.status);
    expect(await readUserDeletedAt(user.userId)).not.toBeNull();

    const [orgRow] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, newOrgId));
    const [billingRow] = await db
      .select({ status: organizationBilling.status })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, newOrgId));
    if (createOrgRes.status === 403) {
      expect(orgRow).toBeUndefined();
    } else {
      // Org creation committed first as a sole-member unbilled org; deletion
      // then ran and purged it immediately rather than leaving it orphaned.
      expect(billingRow?.status).toBe("purged");
    }
  },
  concurrencyTimeoutMs,
);

test.skipIf(!isPostgres)(
  "concurrent account deletion and shared-org leave request serialize without deadlock",
  async () => {
    const admin = createTestUser();
    const member = createTestUser();
    await registerAndAuthenticateWithOrganization(admin);
    await registerAndAuthenticateWithOrganization(member);
    const sharedOrgId = await createSharedOrganizationForAccountDeletion(
      admin,
      { activateBilling: true },
    );
    await addMemberGroupUser({
      actor: admin,
      memberUserId: member.userId,
      organizationId: sharedOrgId,
    });
    const leaveRequest = await buildSignedLeaveRequest(member, sharedOrgId);

    // Queue account deletion first in the FIFO lock wait queue on `sharedOrgId`
    // before starting the leave request so reversed lock order in
    // `memberships.ts` (`lockUserDeviceChainsShared -> orgHead`) would deadlock.
    const [deleteRes, leaveRes] = await runQueuedBehindLock({
      acquire: async (tx) => {
        await lockOrganizationReadModelHeadForUpdateInTransaction(
          tx,
          sharedOrgId,
        );
      },
      first: () => submitDeleteAccount(member.token, {}),
      queryFragment: "organization_read_model_heads",
      second: () =>
        Promise.resolve(
          routeApp.request(
            `/organization-memberships/${sharedOrgId}/leave-request`,
            {
              body: JSON.stringify(leaveRequest),
              headers: {
                Authorization: `Bearer ${member.token}`,
                "Content-Type": "application/json",
              },
              method: "PUT",
            },
          ),
        ),
      sequentialWait: true,
    });
    expect(deleteRes.status).toBe(200);
    expect([200, 404]).toContain(leaveRes.status);
    const [entry] = await db
      .select({
        leaveRequest: organizationRosterEntries.leaveRequest,
        status: organizationRosterEntries.status,
      })
      .from(organizationRosterEntries)
      .where(
        and(
          eq(organizationRosterEntries.organizationId, sharedOrgId),
          eq(organizationRosterEntries.userId, member.userId),
        ),
      );
    expect(entry).toEqual({ leaveRequest: null, status: "disabled" });
  },
  concurrencyTimeoutMs,
);

test.skipIf(!isPostgres)(
  "account deletion re-checks and locks a shared org enrolled while locking an earlier head",
  async () => {
    const admin = createTestUser();
    const member = createTestUser();
    await registerAndAuthenticateWithOrganization(admin);
    await registerAndAuthenticateWithOrganization(member);
    const [earlierOrgId, laterOrgId] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
    ].sort(compareCanonicalStrings);
    invariant(earlierOrgId && laterOrgId, "expected sorted org ids");

    // Provision both orgs up front so `laterOrgId` is in the member's roster
    // before deletion starts, while `earlierOrgId` (which sorts BEFORE
    // `laterOrgId`) is enrolled only after deletion blocks on `laterOrgId`.
    const activePeriodEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    for (const orgId of [laterOrgId, earlierOrgId]) {
      const body = await createOrganizationRequestBody(admin, {
        organizationId: orgId,
      });
      expect((await submitCreateOrganization(admin, body)).status).toBe(200);
      await db
        .update(organizationBilling)
        .set({
          currentPeriodEndsAt: activePeriodEnd,
          seatCount: 10,
          status: "active",
        })
        .where(eq(organizationBilling.organizationId, orgId));
    }
    await addMemberGroupUser({
      actor: admin,
      memberUserId: member.userId,
      organizationId: laterOrgId,
    });

    const laterHeadGate = await holdPostgresLock(async (tx) => {
      await lockOrganizationReadModelHeadForUpdateInTransaction(tx, laterOrgId);
    });
    let deletePromise: Promise<Response> | undefined;
    let cursorAfterEnroll = 0n;
    let syncError: unknown;
    try {
      deletePromise = submitDeleteAccount(member.token, {});
      await waitForPostgresLockWait({
        blockerPid: laterHeadGate.backendPid,
        minimumWaiters: 1,
        queryFragment: "organization_read_model_heads",
      });
      await addMemberGroupUser({
        actor: admin,
        memberUserId: member.userId,
        organizationId: earlierOrgId,
      });
      cursorAfterEnroll = await readDirectoryCursor(earlierOrgId);
    } catch (error) {
      syncError = error;
    } finally {
      await laterHeadGate.release();
    }

    if (!deletePromise) throw syncError;
    const deleteRes = await deletePromise;
    if (syncError) throw syncError;

    expect(deleteRes.status).toBe(200);
    const body = (await deleteRes.json()) as {
      disabledSharedOrganizationIds: string[];
    };
    expect(body.disabledSharedOrganizationIds).toEqual([
      earlierOrgId,
      laterOrgId,
    ]);
    expect(await readDirectoryCursor(earlierOrgId)).toBeGreaterThan(
      cursorAfterEnroll,
    );
  },
  concurrencyTimeoutMs,
);

test.skipIf(!isPostgres)(
  "the only two admins of a shared org racing DELETE /auth/account serialize into one 200 and one 409",
  async () => {
    const adminA = createTestUser();
    const adminB = createTestUser();
    const memberC = createTestUser();
    await registerAndAuthenticateWithOrganization(adminA);
    await registerAndAuthenticateWithOrganization(adminB);
    await registerAndAuthenticateWithOrganization(memberC);
    const sharedOrgId = await createSharedOrganizationForAccountDeletion(
      adminA,
      { activateBilling: true },
    );
    await addUserToAdminGroup({
      actor: adminA,
      member: adminB,
      organizationId: sharedOrgId,
    });
    await addMemberGroupUser({
      actor: adminA,
      memberUserId: memberC.userId,
      organizationId: sharedOrgId,
    });

    const [resA, resB] = await runQueuedBehindLock({
      acquire: async (tx) => {
        await lockOrganizationReadModelHeadForUpdateInTransaction(
          tx,
          sharedOrgId,
        );
      },
      first: () => submitDeleteAccount(adminA.token, {}),
      queryFragment: "organization_read_model_heads",
      second: () => submitDeleteAccount(adminB.token, {}),
    });

    expect([resA.status, resB.status].sort()).toEqual([200, 409]);
    const refusedRes = resA.status === 409 ? resA : resB;
    const survivingAdmin = resA.status === 409 ? adminA : adminB;
    const deletedAdmin = resA.status === 409 ? adminB : adminA;
    expect(await refusedRes.json()).toMatchObject({
      code: ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
      organizationIds: [sharedOrgId],
    });
    expect(await readUserDeletedAt(deletedAdmin.userId)).not.toBeNull();
    expect(await readUserDeletedAt(survivingAdmin.userId)).toBeNull();

    const [survivingRoster] = await db
      .select({ status: organizationRosterEntries.status })
      .from(organizationRosterEntries)
      .where(
        and(
          eq(organizationRosterEntries.organizationId, sharedOrgId),
          eq(organizationRosterEntries.userId, survivingAdmin.userId),
        ),
      );
    expect(survivingRoster?.status).toBe("active");
  },
  concurrencyTimeoutMs,
);
