import { test } from "bun:test";
import type { NativeSubscriptionStore } from "../../billing";
import type {
  ErrorResponse,
  OrganizationBillingHistoryResponse,
  OrganizationBillingManagementUrlResponse,
  OrganizationBillingResponse,
} from "../../response";
import {
  assertTypes,
  type IsEqual,
  type OperationPathParams,
  type PathOperationMatches,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match organization billing contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/organizations/{organizationId}/billing",
        "get",
        "organizations.billing.get"
      >,
      ResponseWireEqual<
        "organizations.billing.get",
        OrganizationBillingResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/billing/history",
        "get",
        "organizations.billing.history.get"
      >,
      ResponseWireEqual<
        "organizations.billing.history.get",
        OrganizationBillingHistoryResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/billing/management-url",
        "get",
        "organizations.billing.managementUrl.get"
      >,
      ResponseWireEqual<
        "organizations.billing.managementUrl.get",
        OrganizationBillingManagementUrlResponse
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/billing/native/{store}/claim",
        "post",
        "organizations.billing.native.claim"
      >,
      IsEqual<
        OperationPathParams<"organizations.billing.native.claim">,
        { organizationId: string; store: NativeSubscriptionStore }
      >,
      ResponseWireEqual<
        "organizations.billing.native.claim",
        OrganizationBillingResponse
      >,
      ResponseWireEqual<
        "organizations.billing.native.claim",
        ErrorResponse,
        503
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/billing/trial",
        "post",
        "organizations.billing.trial.start"
      >,
      ResponseWireEqual<
        "organizations.billing.trial.start",
        OrganizationBillingResponse
      >,
    ]
  >();
});
