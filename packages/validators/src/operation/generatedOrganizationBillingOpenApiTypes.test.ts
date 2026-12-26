import { test } from "bun:test";
import type { NativeSubscriptionStore } from "../billing";
import type {
  ErrorResponse,
  OrganizationBillingHistoryResponse,
  OrganizationBillingManagementUrlResponse,
  OrganizationBillingResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type BillingOperation = operations["organizations.billing.get"];
type BillingResponse =
  BillingOperation["responses"][200]["content"]["application/json"];
type HistoryOperation = operations["organizations.billing.history.get"];
type HistoryResponse =
  HistoryOperation["responses"][200]["content"]["application/json"];
type ManagementOperation =
  operations["organizations.billing.managementUrl.get"];
type ManagementResponse =
  ManagementOperation["responses"][200]["content"]["application/json"];
type NativeClaimOperation = operations["organizations.billing.native.claim"];
type NativeClaimPathParams = NativeClaimOperation["parameters"]["path"];
type NativeClaimResponse =
  NativeClaimOperation["responses"][200]["content"]["application/json"];
type NativeClaimUnavailableResponse =
  NativeClaimOperation["responses"][503]["content"]["application/json"];
type TrialOperation = operations["organizations.billing.trial.start"];
type TrialResponse =
  TrialOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match organization billing contracts", () => {
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing"]["get"],
      BillingOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<BillingResponse>,
      NormalizeWireType<OrganizationBillingResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing/history"]["get"],
      HistoryOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<HistoryResponse>,
      NormalizeWireType<OrganizationBillingHistoryResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing/management-url"]["get"],
      ManagementOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<ManagementResponse>,
      NormalizeWireType<OrganizationBillingManagementUrlResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing/native/{store}/claim"]["post"],
      NativeClaimOperation
    >
  >();
  assertType<
    IsEqual<
      NativeClaimPathParams,
      { organizationId: string; store: NativeSubscriptionStore }
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<NativeClaimResponse>,
      NormalizeWireType<OrganizationBillingResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<NativeClaimUnavailableResponse>,
      NormalizeWireType<ErrorResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/billing/trial"]["post"],
      TrialOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<TrialResponse>,
      NormalizeWireType<OrganizationBillingResponse>
    >
  >();
});
