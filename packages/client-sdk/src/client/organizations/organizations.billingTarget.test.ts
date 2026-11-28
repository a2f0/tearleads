import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import { createOrganizations } from ".";

test("billing targets follow the current authenticated session", async () => {
  const { close, execSql } = await createTestExecSql(
    "organizations-explicit-billing-target-test",
  );
  const activeOrganizationId = "active-org";
  const replacementOrganizationId = "replacement-org";
  const requests: Array<{ operation: string; organizationId: string }> = [];
  const apiClient = createMockApiClient({
    cancelStripeSubscription: async (organizationId) => {
      requests.push({ operation: "cancel", organizationId });
      return { cancelAt: null };
    },
    createStripeCheckout: async (organizationId) => {
      requests.push({ operation: "checkout", organizationId });
      return {
        data: { clientSecret: "pi_secret", subscriptionId: "sub_1" },
        ok: true,
      };
    },
    createStripeCheckoutSession: async (organizationId) => {
      requests.push({ operation: "hosted-checkout", organizationId });
      return { data: { url: null }, ok: true };
    },
    getOrganizationBillingHistory: async (organizationId) => {
      requests.push({ operation: "history", organizationId });
      return { entries: [], organizationId };
    },
    getOrganizationBillingManagementUrl: async (organizationId) => {
      requests.push({ operation: "management-url", organizationId });
      return { managementUrl: null };
    },
    getStripeCheckoutOptions: async (organizationId) => {
      requests.push({ operation: "options", organizationId });
      return { data: { options: [] }, ok: true };
    },
    startOrganizationTrial: async (organizationId) => {
      requests.push({ operation: "trial", organizationId });
      return null;
    },
  });
  let workflowInput = createWorkflowInputFixture({
    apiClient,
    auth: { organizationId: activeOrganizationId, userId: "user-1" },
    execSql,
  });
  const organizations = createOrganizations(
    createInternalRuntimeFixture(() => workflowInput),
    () => {
      throw new Error("No organization is resumed in this test");
    },
  );

  async function runBilling(organizationId?: string) {
    return Promise.all([
      organizations.loadStripeCheckoutOptions(organizationId),
      organizations.createStripeCheckout("price_1", organizationId),
      organizations.createStripeCheckoutSession(
        "price_1",
        "https://app.test/billing",
        organizationId,
      ),
      organizations.startTrial(organizationId),
      organizations.loadBillingHistory(organizationId),
      organizations.loadBillingManagementUrl(organizationId),
      organizations.cancelStripeSubscription(organizationId),
    ]);
  }

  try {
    await runBilling(replacementOrganizationId);

    expect(requests).toEqual([
      { operation: "options", organizationId: replacementOrganizationId },
      { operation: "checkout", organizationId: replacementOrganizationId },
      {
        operation: "hosted-checkout",
        organizationId: replacementOrganizationId,
      },
      { operation: "trial", organizationId: replacementOrganizationId },
      { operation: "history", organizationId: replacementOrganizationId },
      {
        operation: "management-url",
        organizationId: replacementOrganizationId,
      },
      { operation: "cancel", organizationId: replacementOrganizationId },
    ]);

    await expect(runBilling("")).resolves.toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(requests).toHaveLength(7);

    requests.length = 0;
    await runBilling();
    expect(requests).toEqual([
      { operation: "options", organizationId: activeOrganizationId },
      { operation: "checkout", organizationId: activeOrganizationId },
      { operation: "hosted-checkout", organizationId: activeOrganizationId },
      { operation: "trial", organizationId: activeOrganizationId },
      { operation: "history", organizationId: activeOrganizationId },
      { operation: "management-url", organizationId: activeOrganizationId },
      { operation: "cancel", organizationId: activeOrganizationId },
    ]);

    workflowInput = {
      ...workflowInput,
      auth: {
        ...workflowInput.auth,
        organizationId: replacementOrganizationId,
      },
    };
    requests.length = 0;
    await runBilling();
    expect(requests).toEqual([
      { operation: "options", organizationId: replacementOrganizationId },
      { operation: "checkout", organizationId: replacementOrganizationId },
      {
        operation: "hosted-checkout",
        organizationId: replacementOrganizationId,
      },
      { operation: "trial", organizationId: replacementOrganizationId },
      { operation: "history", organizationId: replacementOrganizationId },
      {
        operation: "management-url",
        organizationId: replacementOrganizationId,
      },
      { operation: "cancel", organizationId: replacementOrganizationId },
    ]);

    for (const auth of [
      { isAuthenticated: false, organizationId: activeOrganizationId },
      { isAuthenticated: true, organizationId: null },
      { isAuthenticated: true, organizationId: "" },
    ]) {
      workflowInput = {
        ...workflowInput,
        auth: { ...workflowInput.auth, ...auth },
      };
      requests.length = 0;
      await expect(runBilling()).resolves.toEqual([
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
      await expect(runBilling(replacementOrganizationId)).resolves.toEqual([
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
      expect(requests).toEqual([]);
    }
  } finally {
    close();
  }
});
