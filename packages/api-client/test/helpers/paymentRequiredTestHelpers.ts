import { HttpResponse } from "msw";
import { ApiClient } from "../../src/ApiClient";
import { apiBaseUrl } from "./apiClientTestHarness";

export function createPaymentRequiredTrackingClient() {
  const blockedOrganizations: (string | null)[] = [];
  const client = new ApiClient(apiBaseUrl);
  client.setOnPaymentRequired((organizationId) => {
    blockedOrganizations.push(organizationId);
  });
  return { blockedOrganizations, client };
}

export function paymentRequiredResponse(body: Record<string, unknown>) {
  return HttpResponse.json(body, {
    status: 402,
    statusText: "Payment Required",
  });
}

export function billingInactivePaymentRequiredResponse(
  organizationId: string,
  error: string,
) {
  return paymentRequiredResponse({
    error,
    organizationId,
    reason: "billing_inactive",
  });
}
