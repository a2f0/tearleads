import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobStages,
  containerSyncTombstones,
  documentManifestObservations,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationReadModelHeads,
  organizationRosterEntries,
  purgedObjectReservations,
  rootAuditEvents,
  userDeviceStates,
  userDevices,
  users,
  userTwoFactor,
  userTwoFactorRecoveryCodes,
} from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  computeAccessEventBodyHash,
  deviceSignerName,
  sign,
  signAccessEvent,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  type DeleteAccountResponse,
  VERIFY_ERROR_CODES,
} from "@tearleads/validators/response";
import { and, desc, eq } from "drizzle-orm";
import invariant from "invariant";
import { requestChallenge, submitVerify } from "../../../test/helpers/api";
import {
  ACCOUNT_DELETE_TEST_CLIENT_IP,
  createSharedOrganizationForAccountDeletion,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { authenticate } from "../../../test/helpers/authenticate";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { grantTestRootAccess } from "../../../test/helpers/rootOperator";
import { routeApp } from "../../routeApp";
import { loadStoredAccessEventSigner } from "../../workflows/signerPublicKey";

async function signInWithRootKey(user: TestUser): Promise<Response> {
  const challengeResponse = await requestChallenge(user.fingerprint);
  expect(challengeResponse.status).toBe(200);
  const { challenge } = (await challengeResponse.json()) as {
    challenge: string;
  };
  return submitVerify(
    user.fingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint: user.fingerprint,
      }),
      user.signing.signingPrivateKey,
    ),
  );
}

test("account deletion tombstones user, scrubs private state, preserves signing keys, purges personal org without reservations, sweeps sessions, and blocks verify/root suspension", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const firstToken = user.token;
  await authenticate(user);
  const secondToken = user.token;

  const rootOperator = createTestUser();
  await registerAndAuthenticateWithOrganization(rootOperator);
  await grantTestRootAccess(rootOperator);

  // Seed user-scoped records that deletion must scrub/delete.
  await db
    .update(users)
    .set({
      lastActiveAt: new Date("2026-05-01T00:00:00.000Z"),
      registrationSourceIpAddress: "198.51.100.10",
    })
    .where(eq(users.id, user.userId));
  await db.insert(purgedObjectReservations).values({
    objectId: crypto.randomUUID(),
    objectKind: "document",
    ownerUserId: user.userId,
    purgedOrganizationId: crypto.randomUUID(),
  });
  await db.insert(containerSyncTombstones).values({
    containerId: crypto.randomUUID(),
    depth: 1,
    organizationId: personalOrgId,
    parentId: user.rootContainerId,
    reason: "deleted",
    userId: user.userId,
  });
  await db.insert(documentManifestObservations).values({
    documentId: crypto.randomUUID(),
    manifestHash: "a".repeat(64),
    userId: user.userId,
  });
  await db.insert(blobStages).values({
    byteLength: 1024,
    expiresAt: new Date(Date.now() + 3600_000),
    organizationId: personalOrgId,
    ownerUserId: user.userId,
    sha256: "b".repeat(64),
    storageKey: `stages/${crypto.randomUUID()}`,
    uploadId: `upload-${crypto.randomUUID()}`,
  });

  // Produce a historical access event signed by the user's device key before deletion.
  const deviceFingerprint = await toFingerprint(
    user.device.signingKeyPair.signingPublicKey,
  );
  const historicalEvent = await signAccessEvent(
    {
      bodyHash: await computeAccessEventBodyHash({}),
      dependencyManifestHashes: [],
      eventId: crypto.randomUUID(),
      eventType: "container.grant",
      objectId: crypto.randomUUID(),
      objectKind: "container",
      organizationId: crypto.randomUUID(),
      previousManifestHash: null,
      signedAt: "2026-05-01T12:00:00.000Z",
      signerDeviceId: deviceSignerName({
        deviceId: user.device.deviceId,
        stateHash: user.userDeviceStateHash,
      }),
      signerKeyFingerprint: deviceFingerprint,
      signerUserId: user.userId,
      version: 1,
    },
    user.device.signingKeyPair.signingPrivateKey,
  );

  const response = await submitDeleteAccount(secondToken, {});
  expect(response.status).toBe(200);
  const body = (await response.json()) as DeleteAccountResponse;
  expect(body).toEqual({
    deleted: true,
    deletedAt: expect.any(String),
    disabledSharedOrganizationIds: [],
    personalOrganizationId: personalOrgId,
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled: false,
  });

  // 1. User row is tombstoned (never hard-deleted) and IP/activity cleared.
  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, user.userId));
  invariant(userRow, "user row must remain tombstoned");
  expect(userRow.deletedAt).not.toBeNull();
  expect(userRow.registrationSourceIpAddress).toBeNull();
  expect(userRow.lastActiveAt).toBeNull();

  // 2. Private/ephemeral user rows are deleted.
  expect(
    await db
      .select()
      .from(userTwoFactor)
      .where(eq(userTwoFactor.userId, user.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(userTwoFactorRecoveryCodes)
      .where(eq(userTwoFactorRecoveryCodes.userId, user.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(purgedObjectReservations)
      .where(eq(purgedObjectReservations.ownerUserId, user.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(containerSyncTombstones)
      .where(eq(containerSyncTombstones.userId, user.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(documentManifestObservations)
      .where(eq(documentManifestObservations.userId, user.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(blobStages)
      .where(eq(blobStages.ownerUserId, user.userId)),
  ).toHaveLength(0);

  // 3. user_device_states private key envelopes/keyring are scrubbed, while
  // user_devices.signingPublicKey remains intact for historical verification!
  const deviceStates = await db
    .select()
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, user.userId));
  expect(deviceStates.length).toBeGreaterThan(0);
  for (const state of deviceStates) {
    expect(state.keyEnvelopes).toBeNull();
    expect(state.sealedUserKeyring).toBeNull();
  }
  const devices = await db
    .select()
    .from(userDevices)
    .where(eq(userDevices.userId, user.userId));
  expect(devices.length).toBeGreaterThan(0);
  const resolvedSigner = await loadStoredAccessEventSigner(db, {
    error: (msg) => new Error(msg),
    event: historicalEvent,
  });
  expect(resolvedSigner).toEqual(user.device.signingKeyPair.signingPublicKey);

  // 4. Root audit event recorded.
  const [auditRow] = await db
    .select()
    .from(rootAuditEvents)
    .where(
      and(
        eq(rootAuditEvents.action, "auth.account.delete"),
        eq(rootAuditEvents.targetUserId, user.userId),
      ),
    )
    .orderBy(desc(rootAuditEvents.occurredAt))
    .limit(1);
  expect(auditRow).toMatchObject({
    action: "auth.account.delete",
    actorUserId: user.userId,
    sourceIpAddress: ACCOUNT_DELETE_TEST_CLIENT_IP,
    targetOrganizationId: personalOrgId,
    targetUserId: user.userId,
  });

  // 5. Personal org is immediately purged with ZERO purged_object_reservations!
  const [personalBilling] = await db
    .select()
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, personalOrgId));
  expect(personalBilling?.status).toBe("purged");
  expect(
    await db
      .select()
      .from(purgedObjectReservations)
      .where(eq(purgedObjectReservations.purgedOrganizationId, personalOrgId)),
  ).toHaveLength(0);

  // 6. All sessions swept -> old bearer tokens rejected with 401.
  for (const token of [firstToken, secondToken]) {
    const res = await routeApp.request("/auth/sessions", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  }

  // 7. POST /auth/verify with valid signature returns 403 account_deleted.
  const verifyRes = await signInWithRootKey(user);
  expect(verifyRes.status).toBe(403);
  expect(await verifyRes.json()).toEqual({
    authenticated: false,
    code: VERIFY_ERROR_CODES.accountDeleted,
    error: "Account deleted",
  });

  // 8. Root identity detail surfaces deletedAt and root suspension routes refuse with 409.
  const rootDetailRes = await routeApp.request(
    `/root/identities/${user.userId}`,
    {
      headers: { Authorization: `Bearer ${rootOperator.token}` },
    },
  );
  expect(rootDetailRes.status).toBe(200);
  expect(await rootDetailRes.json()).toMatchObject({
    identity: {
      deletedAt: body.deletedAt,
      userId: user.userId,
    },
    sessions: [],
  });

  for (const method of ["PUT", "DELETE"] as const) {
    const suspensionRes = await routeApp.request(
      `/root/identities/${user.userId}/suspension`,
      {
        headers: { Authorization: `Bearer ${rootOperator.token}` },
        method,
      },
    );
    expect(suspensionRes.status).toBe(409);
    expect(await suspensionRes.json()).toEqual({ error: "Account deleted" });
  }
});

test("non-blocking shared org member deletion disables roster, advances directory cursor, and releases open seat", async () => {
  const admin = createTestUser();
  await registerAndAuthenticateWithOrganization(admin);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  const sharedOrgId = await createSharedOrganizationForAccountDeletion(admin, {
    activateBilling: true,
  });
  await addMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId: sharedOrgId,
  });

  // Give the shared org an open seat assignment for the member.
  const now = new Date();
  await db
    .update(organizationBilling)
    .set({ seatCount: 5, status: "active" })
    .where(eq(organizationBilling.organizationId, sharedOrgId));
  await db
    .insert(organizationBillingSeatAssignments)
    .values({
      assignedAt: now,
      assignmentSourceId: "test-seat",
      assignmentSourceType: "billing_transition",
      organizationId: sharedOrgId,
      userId: member.userId,
    })
    .onConflictDoNothing();

  const [headBefore] = await db
    .select({ directoryCursor: organizationReadModelHeads.directoryCursor })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, sharedOrgId));
  invariant(headBefore, "expected read model head");

  const deleteRes = await submitDeleteAccount(member.token, {});
  expect(deleteRes.status).toBe(200);
  const deleted = (await deleteRes.json()) as DeleteAccountResponse;
  expect(deleted.disabledSharedOrganizationIds).toEqual([sharedOrgId]);

  const [roster] = await db
    .select()
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, sharedOrgId),
        eq(organizationRosterEntries.userId, member.userId),
      ),
    );
  expect(roster?.status).toBe("disabled");
  expect(roster?.disabledAt).not.toBeNull();
  expect(roster?.disabledByUserId).toBe(member.userId);

  const [headAfter] = await db
    .select({ directoryCursor: organizationReadModelHeads.directoryCursor })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, sharedOrgId));
  invariant(headAfter, "expected read model head after");
  expect(headAfter.directoryCursor).toBeGreaterThan(headBefore.directoryCursor);

  const [seat] = await db
    .select()
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, sharedOrgId),
        eq(organizationBillingSeatAssignments.userId, member.userId),
      ),
    );
  expect(seat?.releasedAt).not.toBeNull();
  expect(seat?.releaseSourceId).toBe(`account-delete:${member.userId}`);

  const seatEvents = await db
    .select()
    .from(organizationBillingSeatEvents)
    .where(
      and(
        eq(organizationBillingSeatEvents.organizationId, sharedOrgId),
        eq(organizationBillingSeatEvents.userId, member.userId),
        eq(organizationBillingSeatEvents.eventType, "seat_released"),
      ),
    );
  expect(seatEvents).toHaveLength(1);
  expect(seatEvents[0]).toMatchObject({
    activeSeatCount: 1,
    eventType: "seat_released",
    licensedSeatCount: 5,
    quantityDelta: 0,
    sourceId: `account-delete:${member.userId}`,
    sourceType: "billing_transition",
  });
});
