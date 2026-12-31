import { expect, test } from "bun:test";
import {
  cancelEngineStripeSubscription,
  changeEngineStripePlan,
  checkEngineNativePurchaseEligibility,
  claimEngineNativeSubscription,
  createEngineStripeCheckout,
  createEngineStripeCheckoutSession,
  listEngineAccessiblePendingBlobDeletions,
  listEnginePendingBlobDeletions,
  listEngineUserOrganizations,
  loadEngineBilling,
  loadEngineBillingHistory,
  loadEngineBillingManagementUrl,
  loadEngineStripeCheckoutOptions,
  readRecordField,
  setEngineOrganizationLeaveRequested,
  startEngineTrial,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeOrgReadModelStateFixture,
} from "../../../test/helpers/engineIntegrationHarness";
import { createEngineRootAdmin } from "./engineRootAdmin";

test("billing and organization query workflows route through remoteBillingWorkflow and remoteOrgWorkflow", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "getOrgReadModel") {
        return {
          kind: "orgReadModel",
          readModel: {
            appliedCursor: "cur-1",
            dataUsage: null,
            directoryUsers: [],
            grants: [],
            groupMembers: [],
            groups: [
              {
                createdAt: "2026-01-01T00:00:00Z",
                groupId: "grp-members",
                isBuiltin: true,
                keyEpoch: 2,
                keyFingerprint: null,
                memberCount: 1,
                membersStateHash: "hash-mm1",
                name: "Members",
                nameUnreadable: false,
                stateHash: "hash-m1",
                stateVersion: 2,
              },
            ],
            organizationId: "org-1",
            paused: false,
            requesterIsAdmin: false,
            state: makeOrgReadModelStateFixture(null),
          },
        };
      }
      return { kind: "closed" };
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation === "listUserOrganizations") {
        return {
          data: {
            memberships: [
              {
                isPersonalOrganizationOwner: true,
                leaveRequestedAt: null,
                organizationId: "org-1",
                syncPaused: false,
              },
            ],
            revision: "rev-1",
          },
          ok: true,
        };
      }
      if (operation === "leaveOrganization") {
        return {
          data: {
            membership: {
              isPersonalOrganizationOwner: false,
              leaveRequestedAt: readRecordField(input, "withdraw")
                ? null
                : "2026-06-01T00:00:00Z",
              organizationId: "org-1",
              syncPaused: false,
            },
          },
          ok: true,
        };
      }
      if (
        operation === "listPendingBlobDeletions" ||
        operation === "listAccessiblePendingBlobDeletions"
      ) {
        return { data: { blobs: [], nextAfterId: null }, ok: true };
      }
      if (operation === "billing") {
        const action = String(readRecordField(input, "action") ?? "");
        if (
          action === "getStatus" ||
          action === "startTrial" ||
          action === "claimNativeSubscription"
        ) {
          return {
            data: {
              billing: {
                activeMemberCount: 1,
                assignedSeatCount: 1,
                assignedUserIds: ["user-1"],
                canCancelDirectly: true,
                currentPeriodEndsAt: "2026-07-01T00:00:00Z",
                currentPeriodStartsAt: "2026-06-01T00:00:00Z",
                currentUserHasSyncSeat: true,
                disabledAt: null,
                organizationId: "org-1",
                pendingSeatCount: null,
                provider: null,
                purgeAfter: null,
                seatCount: 5,
                status: "active",
                subscriptionSource: "stripe",
                trialEndsAt: null,
              },
            },
            ok: true,
          };
        }
        if (action === "getHistory") {
          return { data: { entries: [], organizationId: "org-1" }, ok: true };
        }
        if (action === "getManagementUrl") {
          return {
            data: { managementUrl: "https://stripe.test/portal" },
            ok: true,
          };
        }
        if (action === "checkNativeEligibility") {
          // Matches Rust engine output which omits `reason` when eligible.
          return { data: { eligible: true }, ok: true };
        }
        if (action === "getStripeOptions") {
          return { data: { options: [] }, ok: true };
        }
        if (action === "createStripeCheckout") {
          return {
            data: { subscriptionId: "sub-1" },
            ok: true,
            sensitiveData: { clientSecret: "cs_secret_1" },
          };
        }
        if (action === "createStripeCheckoutSession") {
          return { data: { url: "https://checkout.stripe.test/s" }, ok: true };
        }
        if (action === "cancelStripeSubscription") {
          return { data: { cancelAt: 1700000000 }, ok: true };
        }
        if (action === "changeStripePlan") {
          return { data: { change: "upgraded" }, ok: true };
        }
      }
      return { data: {}, ok: true };
    },
  });

  try {
    expect(await listEngineUserOrganizations(harness.client)).toHaveLength(1);
    expect(
      (
        await setEngineOrganizationLeaveRequested(
          harness.client,
          tearleads,
          "org-1",
          true,
          "https://api.example.test",
        )
      ).status,
    ).toBe("updated");
    expect(
      (
        await setEngineOrganizationLeaveRequested(
          harness.client,
          tearleads,
          "org-1",
          false,
          "https://api.example.test",
        )
      ).status,
    ).toBe("updated");
    expect(
      (await listEnginePendingBlobDeletions(harness.client, "org-1")).ok,
    ).toBe(true);
    expect(
      (await listEngineAccessiblePendingBlobDeletions(harness.client, "org-1"))
        .ok,
    ).toBe(true);

    expect(await loadEngineBilling(harness.client, "org-1")).toBeTruthy();
    expect(await startEngineTrial(harness.client, "org-1")).toBeTruthy();
    expect(
      await loadEngineBillingHistory(harness.client, "org-1"),
    ).toBeTruthy();
    expect(
      (await loadEngineBillingManagementUrl(harness.client, "org-1"))
        ?.managementUrl,
    ).toBe("https://stripe.test/portal");
    expect(
      (
        await checkEngineNativePurchaseEligibility(
          harness.client,
          "org-1",
          "app_store",
        )
      )?.eligible,
    ).toBe(true);
    expect(
      await claimEngineNativeSubscription(harness.client, "org-1", "app_store"),
    ).toBeTruthy();
    expect(
      await loadEngineStripeCheckoutOptions(harness.client, "org-1"),
    ).toBeTruthy();
    expect(
      await createEngineStripeCheckout(harness.client, "org-1", "price-1"),
    ).toEqual({ clientSecret: "cs_secret_1", subscriptionId: "sub-1" });
    expect(
      (
        await createEngineStripeCheckoutSession(
          harness.client,
          "org-1",
          "price-1",
          "https://app.test",
        )
      )?.url,
    ).toBe("https://checkout.stripe.test/s");
    expect(
      (await cancelEngineStripeSubscription(harness.client, "org-1"))?.cancelAt,
    ).toBe(1700000000);
    expect(
      await changeEngineStripePlan(harness.client, "org-1", "price-2", 5),
    ).toBe("upgraded");
    expect(
      harness.commands.some((cmd) => cmd.method === "remoteBillingWorkflow"),
    ).toBe(true);
    expect(
      harness.commands.some((cmd) => cmd.method === "remoteOrgWorkflow"),
    ).toBe(true);
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("createEngineRootAdmin enforces fail-closed root & session-change guards and unwraps nested responses", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    isRoot: false,
    userId: "user-non-root",
  });
  const harness = createWorkflowTransportHarness({
    onWorkflow: (_kind, operation) => {
      if (operation === "listIdentityOrganizations") {
        return {
          data: {
            organizations: [
              {
                billing: null,
                createdAt: "2026-01-01T00:00:00Z",
                isDefaultOrganization: true,
                organizationId: "org-9",
                roster: {
                  disabledAt: null,
                  holdsSeat: true,
                  joinedAt: "2026-01-01T00:00:00Z",
                  status: "active",
                  syncPausedAt: null,
                },
              },
            ],
          },
          ok: true,
        };
      }
      if (
        operation === "suspendIdentity" ||
        operation === "liftIdentitySuspension"
      ) {
        return {
          data: {
            identity: {
              createdAt: "2026-01-01T00:00:00Z",
              defaultOrganizationId: "org-9",
              deletedAt: null,
              isRoot: false,
              lastActiveAt: null,
              registrationSourceIpAddress: null,
              signingKeyFingerprint: "b".repeat(64),
              suspendedAt:
                operation === "suspendIdentity" ? "2026-01-01T00:00:00Z" : null,
              userId: "u-9",
            },
          },
          ok: true,
        };
      }
      if (operation === "listJobs") {
        return { data: { jobs: [] }, ok: true };
      }
      if (
        operation === "listOrganizationRevenuecatEvents" ||
        operation === "listRevenuecatEventsReport"
      ) {
        return {
          data: {
            events: [],
            nextCursor: null,
          },
          ok: true,
        };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    const root = createEngineRootAdmin(harness.client, tearleads);
    expect(root.isAvailable).toBe(false);
    const denied = await root.listJobs();
    expect(denied.ok).toBe(false);
    expect(harness.commands).toHaveLength(0);

    tearleads.session.setContext({ isRoot: true });
    expect(root.isAvailable).toBe(true);

    const orgs = await root.listIdentityOrganizations("u-9");
    expect(orgs.ok).toBe(true);
    if (orgs.ok) {
      expect(orgs.data).toHaveLength(1);
    }
    const suspended = await root.suspendIdentity("u-9");
    expect(suspended.ok).toBe(true);
    if (suspended.ok) {
      expect(suspended.data.userId).toBe("u-9");
    }
    const rcOrg = await root.listOrganizationRevenuecatEvents("org-9");
    expect(rcOrg.ok).toBe(true);
    const rcReport = await root.listRevenuecatEventsReport({
      disposition: "unmatched",
    });
    expect(rcReport.ok).toBe(true);
    expect(
      harness.commands.some((cmd) => cmd.method === "remoteRootBillingAdmin"),
    ).toBe(true);

    // Mutate session mid-flight -> SESSION_CHANGED fail-closed.
    const inFlight = root.liftIdentitySuspension("u-9");
    tearleads.session.setContext({ isRoot: false });
    const changed = await inFlight;
    expect(changed.ok).toBe(false);
    if (!changed.ok) {
      expect(changed.message).toContain("session changed");
    }
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
