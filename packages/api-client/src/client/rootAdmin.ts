import {
  getRootIdentityOperation,
  getRootJobRunOperation,
  getRootOpsHealthReportOperation,
  getRootOrganizationDataUsageOperation,
  getRootOrganizationOperation,
  liftRootIdentitySuspensionOperation,
  listRootAuditEventsOperation,
  listRootDataUsageReportOperation,
  listRootIdentitiesOperation,
  listRootIdentityOrganizationsOperation,
  listRootJobRunsOperation,
  listRootJobsOperation,
  listRootOrganizationIdentitiesOperation,
  listRootOrganizationRevenuecatEventsOperation,
  listRootOrganizationsOperation,
  listRootPendingBlobDeletionsOperation,
  listRootRevenuecatEventsReportOperation,
  type RootAuditEventsQuery,
  type RootIdentitiesQuery,
  type RootJobRunsQuery,
  type RootOrganizationPageQuery,
  type RootOrganizationsQuery,
  type RootPendingBlobDeletionsQuery,
  type RootRevenuecatEventsQuery,
  type RootRevenuecatEventsReportQuery,
  suspendRootIdentityOperation,
} from "@tearleads/validators/operation";
import type { RootIdentitySuspensionResponse } from "@tearleads/validators/response";
import type { OperationTransport } from "../operationTransportFactory";
import type { RequestResult } from "../types";
import type { ApiClientContext } from "./apiClientContext";
import {
  bindOneArgOp,
  bindOptionalArgOp,
  bindTwoArgOp,
  bindTwoArgOptionalOp,
  bindZeroArgOp,
} from "./operationBinders";

const emptyParams = { params: {} } as const;
const orgParams = (organizationId: string) => ({ params: { organizationId } });
const userParams = (userId: string) => ({ params: { userId } });

function createRootReportReads(t: OperationTransport) {
  return {
    getRootJobRunResult: bindTwoArgOp(
      t,
      getRootJobRunOperation,
      (jobId: string, runId: string) => ({ params: { jobId, runId } }),
    ),
    getRootOpsHealthReportResult: bindZeroArgOp(
      t,
      getRootOpsHealthReportOperation,
      emptyParams,
    ),
    listRootAuditEventsResult: bindOptionalArgOp(
      t,
      listRootAuditEventsOperation,
      (query: RootAuditEventsQuery = {}) => ({ params: {}, query }),
    ),
    listRootDataUsageReportResult: bindOptionalArgOp(
      t,
      listRootDataUsageReportOperation,
      (query: RootOrganizationsQuery = {}) => ({ params: {}, query }),
    ),
    listRootJobRunsResult: bindTwoArgOptionalOp(
      t,
      listRootJobRunsOperation,
      (jobId: string, query: RootJobRunsQuery = {}) => ({
        params: { jobId },
        query,
      }),
    ),
    listRootJobsResult: bindZeroArgOp(t, listRootJobsOperation, emptyParams),
    listRootPendingBlobDeletionsResult: bindOptionalArgOp(
      t,
      listRootPendingBlobDeletionsOperation,
      (query: RootPendingBlobDeletionsQuery = {}) => ({ params: {}, query }),
    ),
    listRootRevenuecatEventsReportResult: bindOptionalArgOp(
      t,
      listRootRevenuecatEventsReportOperation,
      (query: RootRevenuecatEventsReportQuery = {}) => ({ params: {}, query }),
    ),
  };
}

function createRootDirectoryReads(t: OperationTransport) {
  return {
    getRootIdentityResult: bindOneArgOp(
      t,
      getRootIdentityOperation,
      userParams,
    ),
    getRootOrganizationDataUsageResult: bindOneArgOp(
      t,
      getRootOrganizationDataUsageOperation,
      orgParams,
    ),
    getRootOrganizationResult: bindOneArgOp(
      t,
      getRootOrganizationOperation,
      orgParams,
    ),
    listRootIdentitiesResult: bindOptionalArgOp(
      t,
      listRootIdentitiesOperation,
      (query: RootIdentitiesQuery = {}) => ({ params: {}, query }),
    ),
    listRootIdentityOrganizationsResult: bindOneArgOp(
      t,
      listRootIdentityOrganizationsOperation,
      userParams,
    ),
    listRootOrganizationIdentitiesResult: bindTwoArgOptionalOp(
      t,
      listRootOrganizationIdentitiesOperation,
      (organizationId: string, query: RootOrganizationPageQuery = {}) => ({
        params: { organizationId },
        query,
      }),
    ),
    listRootOrganizationRevenuecatEventsResult: bindTwoArgOptionalOp(
      t,
      listRootOrganizationRevenuecatEventsOperation,
      (organizationId: string, query: RootRevenuecatEventsQuery = {}) => ({
        params: { organizationId },
        query,
      }),
    ),
    listRootOrganizationsResult: bindOptionalArgOp(
      t,
      listRootOrganizationsOperation,
      (query: RootOrganizationsQuery = {}) => ({ params: {}, query }),
    ),
  };
}

/** Root operator reads and identity suspensions. */
export function createRootAdminArea(context: ApiClientContext) {
  const t = context.transport;
  return {
    ...createRootReportReads(t),
    ...createRootDirectoryReads(t),
    liftRootIdentitySuspensionResult: (
      userId: string,
    ): Promise<RequestResult<RootIdentitySuspensionResponse>> =>
      t.requestResult(liftRootIdentitySuspensionOperation, userParams(userId)),
    suspendRootIdentityResult: (
      userId: string,
    ): Promise<RequestResult<RootIdentitySuspensionResponse>> =>
      t.requestResult(suspendRootIdentityOperation, userParams(userId)),
  };
}

export type RootAdminArea = ReturnType<typeof createRootAdminArea>;
