import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationRosterEntries,
  principalStates,
  transparencyLogEntries,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { TransparencyMonitorEntriesResponseSchema } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { createSharedOrganizationForAccountDeletion } from "../../../test/helpers/auth/accountDeletionFixtures";
import { authenticate } from "../../../test/helpers/authenticate";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import {
  encodedTransparencyLogPath,
  makeSignedTestCheckpoint,
  TRANSPARENCY_TEST_LOG_KEY_FP,
} from "../../../test/helpers/transparency/transparencyLogFixtures";
import { routeApp } from "../../routeApp";
import { RFC6962_EMPTY_TREE_HASH } from "../../workflows/transparency/tileEngine";
import {
  referenceRfc6962Root,
  rfc6962TestLeafHash,
} from "../../workflows/transparency/tileEngine.testFixtures";

describe("transparency monitor entries route", () => {
  test("redacts unauthorized tenant entries and two-factor-gated orgs on GET /entries", async () => {
    const alice = createTestUser();
    const bob = createTestUser();
    const charlie = createTestUser();
    await registerAndAuthenticateWithOrganization(alice);
    await registerAndAuthenticateWithOrganization(bob);
    const charlieOrgId = await registerAndAuthenticateWithOrganization(charlie);

    const sharedOrgId = await createSharedOrganizationForAccountDeletion(
      alice,
      { activateBilling: true },
    );
    await addMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: sharedOrgId,
    });

    const logId = `transparency.tearleads.com/v1/test/monitor-${crypto.randomUUID()}`;
    const entrySpecs = [
      {
        leafKind: "root_identity_pop" as const,
        objectKey: `user:${alice.userId}`,
        organizationId: null,
        userId: alice.userId,
      },
      {
        leafKind: "root_identity_pop" as const,
        objectKey: `user:${bob.userId}`,
        organizationId: null,
        userId: bob.userId,
      },
      {
        leafKind: "root_identity_pop" as const,
        objectKey: `user:${charlie.userId}`,
        organizationId: null,
        userId: charlie.userId,
      },
      {
        leafKind: "principal_policy_head" as const,
        objectKey: `principal:organization:${sharedOrgId}:${sharedOrgId}`,
        organizationId: sharedOrgId,
        userId: null,
      },
      {
        leafKind: "principal_policy_head" as const,
        objectKey: `principal:organization:${charlieOrgId}:${charlieOrgId}`,
        organizationId: charlieOrgId,
        userId: null,
      },
      // Entry 5 sits past signedTreeSize (= 5) and must never be served.
      {
        leafKind: "user_device_state_head" as const,
        objectKey: `device-chain:${alice.userId}`,
        organizationId: null,
        userId: alice.userId,
      },
    ];
    const leafHashes = entrySpecs.map((_, idx) =>
      rfc6962TestLeafHash(`${logId}:entry:${idx}`),
    );
    const signedSize = 5;
    const sequencedRoot = referenceRfc6962Root(leafHashes);
    const signedRoot = referenceRfc6962Root(leafHashes.slice(0, signedSize));

    await db.insert(transparencyLogs).values({
      genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
      genesisTreeSize: 0,
      logId,
      logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
      sequencedLogRoot: sequencedRoot,
      sequencedTreeSize: entrySpecs.length,
      signedCheckpoint: makeSignedTestCheckpoint(logId, signedSize, signedRoot),
      signedTreeSize: signedSize,
      status: "active",
      witnessedTreeSize: 0,
    });
    await db.insert(transparencyLogEntries).values(
      entrySpecs.map((spec, leafIndex) => ({
        canonicalLeafJson: JSON.stringify({
          leafKind: spec.leafKind,
          objectKey: spec.objectKey,
          version: 1,
        }),
        isTerminal: spec.leafKind === "root_identity_pop",
        leafHash: leafHashes[leafIndex] ?? "",
        leafIndex,
        leafKind: spec.leafKind,
        lineageHash: leafHashes[leafIndex] ?? "",
        logId,
        objectKey: spec.objectKey,
        organizationId: spec.organizationId,
        prevHash: null,
        userId: spec.userId,
      })),
    );

    const unauthRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries"),
    );
    expect(unauthRes.status).toBe(401);

    const aliceRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=10"),
      { headers: { Authorization: `Bearer ${alice.token}` } },
    );
    expect(aliceRes.status).toBe(200);
    const alicePage = TransparencyMonitorEntriesResponseSchema.parse(
      await aliceRes.json(),
    );
    expect(alicePage.treeSize).toBe(signedSize);
    expect(alicePage.hasMore).toBe(false);
    expect(alicePage.nextStartIndex).toBeNull();
    expect(alicePage.twoFactorWithheldOrganizationIds).toEqual([]);
    expect(alicePage.entries).toHaveLength(5);

    expect(alicePage.entries[0]?.visible).toBe(true);
    expect(alicePage.entries[1]?.visible).toBe(true);
    expect(alicePage.entries[2]).toEqual({
      leafHash: leafHashes[2] ?? "",
      leafIndex: 2,
      visible: false,
    });
    expect(alicePage.entries[3]?.visible).toBe(true);
    expect(alicePage.entries[4]).toEqual({
      leafHash: leafHashes[4] ?? "",
      leafIndex: 4,
      visible: false,
    });

    const pagedRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=2"),
      { headers: { Authorization: `Bearer ${alice.token}` } },
    );
    expect(pagedRes.status).toBe(200);
    const paged = TransparencyMonitorEntriesResponseSchema.parse(
      await pagedRes.json(),
    );
    expect(paged.entries).toHaveLength(2);
    expect(paged.hasMore).toBe(true);
    expect(paged.nextStartIndex).toBe(2);

    // Caught-up monitor polling at start === signedTreeSize receives an empty page.
    const caughtUpRes = await routeApp.request(
      encodedTransparencyLogPath(
        logId,
        `/entries?start=${signedSize}&limit=10`,
      ),
      { headers: { Authorization: `Bearer ${alice.token}` } },
    );
    expect(caughtUpRes.status).toBe(200);
    const caughtUp = TransparencyMonitorEntriesResponseSchema.parse(
      await caughtUpRes.json(),
    );
    expect(caughtUp).toEqual({
      entries: [],
      hasMore: false,
      logId,
      nextStartIndex: null,
      startIndex: signedSize,
      treeSize: signedSize,
      twoFactorWithheldOrganizationIds: [],
    });

    // Require 2FA for bob in sharedOrg and open a fresh session without 2FA.
    // Bob sees his own user entry (1), while sharedOrg (3) AND alice (0,
    // only reachable via sharedOrg) MUST be redacted!
    await db
      .update(organizationRosterEntries)
      .set({ twoFactorRequired: true })
      .where(
        and(
          eq(organizationRosterEntries.organizationId, sharedOrgId),
          eq(organizationRosterEntries.userId, bob.userId),
        ),
      );
    await authenticate(bob);

    const bobRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=10"),
      { headers: { Authorization: `Bearer ${bob.token}` } },
    );
    expect(bobRes.status).toBe(200);
    const bobPage = TransparencyMonitorEntriesResponseSchema.parse(
      await bobRes.json(),
    );
    expect(bobPage.twoFactorWithheldOrganizationIds).toEqual([sharedOrgId]);
    expect(bobPage.entries[0]).toEqual({
      leafHash: leafHashes[0] ?? "",
      leafIndex: 0,
      visible: false,
    });
    expect(bobPage.entries[1]?.visible).toBe(true);
    expect(bobPage.entries[2]?.visible).toBe(false);
    expect(bobPage.entries[3]).toEqual({
      leafHash: leafHashes[3] ?? "",
      leafIndex: 3,
      visible: false,
    });
    expect(bobPage.entries[4]?.visible).toBe(false);

    // Add a second shared org (without 2FA) containing both alice and bob.
    // On a page containing only entries 0..1 (alice + bob, no sharedOrg leaf),
    // alice is now authorized via secondOrg so sharedOrg withheld NOTHING on
    // this page and must NOT appear in twoFactorWithheldOrganizationIds.
    const secondSharedOrgId = await createSharedOrganizationForAccountDeletion(
      alice,
      { activateBilling: true },
    );
    await addMemberGroupUser({
      actor: alice,
      memberUserId: bob.userId,
      organizationId: secondSharedOrgId,
    });
    const bobOverlapRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=2"),
      { headers: { Authorization: `Bearer ${bob.token}` } },
    );
    expect(bobOverlapRes.status).toBe(200);
    const bobOverlapPage = TransparencyMonitorEntriesResponseSchema.parse(
      await bobOverlapRes.json(),
    );
    expect(bobOverlapPage.entries[0]?.visible).toBe(true);
    expect(bobOverlapPage.entries[1]?.visible).toBe(true);
    expect(bobOverlapPage.twoFactorWithheldOrganizationIds).toEqual([]);

    // Tamper with sharedOrg's signed principal policy signature: a member's
    // monitor request MUST fail closed with 409 naming the damaged org rather
    // than silently redacting the damaged organization's entries.
    await db
      .update(principalStates)
      .set({ signature: "corrupted-signature" })
      .where(
        and(
          eq(principalStates.principalType, "organization"),
          eq(principalStates.principalId, sharedOrgId),
        ),
      );
    const damagedRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=10"),
      { headers: { Authorization: `Bearer ${alice.token}` } },
    );
    expect(damagedRes.status).toBe(409);
    expect(await damagedRes.json()).toEqual({
      error: expect.stringContaining(sharedOrgId),
    });

    // Outsider Charlie is not a member of sharedOrg, so Charlie never triggers
    // verification on sharedOrg and still receives 200 with sharedOrg redacted.
    const charlieRes = await routeApp.request(
      encodedTransparencyLogPath(logId, "/entries?start=0&limit=10"),
      { headers: { Authorization: `Bearer ${charlie.token}` } },
    );
    expect(charlieRes.status).toBe(200);
    const charliePage = TransparencyMonitorEntriesResponseSchema.parse(
      await charlieRes.json(),
    );
    expect(charliePage.entries[2]?.visible).toBe(true);
    expect(charliePage.entries[3]?.visible).toBe(false);
    expect(charliePage.entries[4]?.visible).toBe(true);
  });
});
