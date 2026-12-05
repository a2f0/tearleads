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
} from "../response";
import type { operations, paths } from "./generatedOpenApi";

type IsAssignable<Left, Right> = [Left] extends [Right] ? true : false;
type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <
        Value,
      >() => Value extends Left ? 1 : 2
      ? true
      : false
    : false;
type WithoutIndexSignatures<Value> = {
  [Key in keyof Value as string extends Key
    ? never
    : number extends Key
      ? never
      : symbol extends Key
        ? never
        : Key]: Value[Key];
};
type NormalizeWireType<Value> = Value extends readonly (infer Item)[]
  ? NormalizeWireType<Item>[]
  : Value extends object
    ? {
        [Key in keyof WithoutIndexSignatures<Value>]: NormalizeWireType<
          Exclude<WithoutIndexSignatures<Value>[Key], undefined>
        >;
      }
    : Value;

type ListIdentitiesOperation = operations["root.identities.list"];
type ListIdentitiesQuery = NonNullable<
  ListIdentitiesOperation["parameters"]["query"]
>;
type ListIdentitiesResponse =
  ListIdentitiesOperation["responses"][200]["content"]["application/json"];
type GetIdentityOperation = operations["root.identities.get"];
type GetIdentityPathParams = GetIdentityOperation["parameters"]["path"];
type GetIdentityResponse =
  GetIdentityOperation["responses"][200]["content"]["application/json"];
type ListIdentityOrganizationsOperation =
  operations["root.identities.organizations.list"];
type ListIdentityOrganizationsResponse =
  ListIdentityOrganizationsOperation["responses"][200]["content"]["application/json"];

function assertType<Condition extends true>(_condition?: Condition): void {}

test("generated OpenAPI types match the root administration contracts", () => {
  assertType<
    IsEqual<paths["/root/identities"]["get"], ListIdentitiesOperation>
  >();
  assertType<
    IsAssignable<
      { cursor: string; fingerprint: string; limit: number },
      ListIdentitiesQuery
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<ListIdentitiesResponse>,
      NormalizeWireType<RootIdentitiesResponse>
    >
  >();

  assertType<
    IsEqual<paths["/root/identities/{userId}"]["get"], GetIdentityOperation>
  >();
  assertType<IsAssignable<GetIdentityPathParams, { userId: string }>>();
  assertType<
    IsAssignable<
      NormalizeWireType<GetIdentityResponse>,
      NormalizeWireType<RootIdentityDetailResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/root/identities/{userId}/organizations"]["get"],
      ListIdentityOrganizationsOperation
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<ListIdentityOrganizationsResponse>,
      NormalizeWireType<RootIdentityOrganizationsResponse>
    >
  >();
});

test("generated root organization responses match their wire contracts", () => {
  assertType<
    IsAssignable<
      NormalizeWireType<
        operations["root.organizations.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootOrganizationsResponse>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<
        operations["root.organizations.get"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootOrganizationDetailResponse>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<
        operations["root.organizations.identities.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootOrganizationIdentitiesResponse>
    >
  >();
});

test("generated Root usage operations preserve the detailed usage contract", () => {
  assertType<
    IsEqual<
      paths["/root/reports/data-usage"]["get"],
      operations["root.reports.dataUsage.list"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.reports.dataUsage.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootDataUsageReportResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.organizations.dataUsage.get"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<OrganizationDataUsageResponse>
    >
  >();
});

test("generated root audit operation matches its wire contract", () => {
  assertType<
    IsEqual<
      paths["/root/audit-events"]["get"],
      operations["root.auditEvents.list"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.auditEvents.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootAuditEventsResponse>
    >
  >();
});

test("generated root ops-health operation matches its wire contract", () => {
  assertType<
    IsEqual<
      paths["/root/reports/ops-health"]["get"],
      operations["root.reports.opsHealth.get"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.reports.opsHealth.get"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootOpsHealthReportResponse>
    >
  >();
});

test("generated root job operations match their wire contracts", () => {
  assertType<
    IsEqual<paths["/root/jobs"]["get"], operations["root.jobs.list"]>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.jobs.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootJobsResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/root/jobs/{jobId}/runs"]["get"],
      operations["root.jobs.runs.list"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.jobs.runs.list"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootJobRunsResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/root/jobs/{jobId}/runs/{runId}"]["get"],
      operations["root.jobs.runs.get"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.jobs.runs.get"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootJobRunResponse>
    >
  >();
});

test("generated root suspension operations match their wire contract", () => {
  assertType<
    IsEqual<
      paths["/root/identities/{userId}/suspension"]["put"],
      operations["root.identities.suspension.put"]
    >
  >();
  assertType<
    IsEqual<
      paths["/root/identities/{userId}/suspension"]["delete"],
      operations["root.identities.suspension.delete"]
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.identities.suspension.put"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootIdentitySuspensionResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<
        operations["root.identities.suspension.delete"]["responses"][200]["content"]["application/json"]
      >,
      NormalizeWireType<RootIdentitySuspensionResponse>
    >
  >();
});
