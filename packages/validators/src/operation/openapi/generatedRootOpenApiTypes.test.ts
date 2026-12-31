import { test } from "bun:test";
import type {
  OrganizationDataUsageResponse,
  RootAuditEventsResponse,
  RootDataUsageReportResponse,
  RootIdentitiesResponse,
  RootIdentityDetailResponse,
  RootIdentityOrganizationsResponse,
  RootIdentitySuspensionResponse,
  RootJobRunResponse,
  RootJobRunsResponse,
  RootJobsResponse,
  RootOpsHealthReportResponse,
  RootOrganizationDetailResponse,
  RootOrganizationIdentitiesResponse,
  RootOrganizationsResponse,
} from "../../response";
import {
  assertType,
  assertTypes,
  type IsAssignable,
  type OperationPathParams,
  type OperationQueryParams,
  type PathOperationMatches,
  type PathResponseWireEqual,
  type ResponseWireAssignable,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match the root administration contracts", () => {
  assertTypes<
    [
      PathOperationMatches<"/root/identities", "get", "root.identities.list">,
      IsAssignable<
        { cursor: string; fingerprint: string; limit: number },
        OperationQueryParams<"root.identities.list">
      >,
      ResponseWireAssignable<"root.identities.list", RootIdentitiesResponse>,
      PathOperationMatches<
        "/root/identities/{userId}",
        "get",
        "root.identities.get"
      >,
      IsAssignable<
        OperationPathParams<"root.identities.get">,
        { userId: string }
      >,
      ResponseWireAssignable<"root.identities.get", RootIdentityDetailResponse>,
      PathOperationMatches<
        "/root/identities/{userId}/organizations",
        "get",
        "root.identities.organizations.list"
      >,
      ResponseWireAssignable<
        "root.identities.organizations.list",
        RootIdentityOrganizationsResponse
      >,
    ]
  >();
});

test("generated root organization responses match their wire contracts", () => {
  assertTypes<
    [
      ResponseWireAssignable<
        "root.organizations.list",
        RootOrganizationsResponse
      >,
      ResponseWireAssignable<
        "root.organizations.get",
        RootOrganizationDetailResponse
      >,
      ResponseWireAssignable<
        "root.organizations.identities.list",
        RootOrganizationIdentitiesResponse
      >,
    ]
  >();
});

test("generated Root usage operations preserve the detailed usage contract", () => {
  assertTypes<
    [
      PathResponseWireEqual<
        "/root/reports/data-usage",
        "get",
        "root.reports.dataUsage.list",
        RootDataUsageReportResponse
      >,
      ResponseWireEqual<
        "root.organizations.dataUsage.get",
        OrganizationDataUsageResponse
      >,
    ]
  >();
});

test("generated root audit operation matches its wire contract", () => {
  assertType<
    PathResponseWireEqual<
      "/root/audit-events",
      "get",
      "root.auditEvents.list",
      RootAuditEventsResponse
    >
  >();
});

test("generated root ops-health operation matches its wire contract", () => {
  assertType<
    PathResponseWireEqual<
      "/root/reports/ops-health",
      "get",
      "root.reports.opsHealth.get",
      RootOpsHealthReportResponse
    >
  >();
});

test("generated root job operations match their wire contracts", () => {
  assertTypes<
    [
      PathResponseWireEqual<
        "/root/jobs",
        "get",
        "root.jobs.list",
        RootJobsResponse
      >,
      PathResponseWireEqual<
        "/root/jobs/{jobId}/runs",
        "get",
        "root.jobs.runs.list",
        RootJobRunsResponse
      >,
      PathResponseWireEqual<
        "/root/jobs/{jobId}/runs/{runId}",
        "get",
        "root.jobs.runs.get",
        RootJobRunResponse
      >,
    ]
  >();
});

test("generated root suspension operations match their wire contract", () => {
  assertTypes<
    [
      PathResponseWireEqual<
        "/root/identities/{userId}/suspension",
        "put",
        "root.identities.suspension.put",
        RootIdentitySuspensionResponse
      >,
      PathResponseWireEqual<
        "/root/identities/{userId}/suspension",
        "delete",
        "root.identities.suspension.delete",
        RootIdentitySuspensionResponse
      >,
    ]
  >();
});
