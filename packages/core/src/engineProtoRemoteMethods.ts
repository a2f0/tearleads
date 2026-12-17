import type { EngineDomainMethods } from "./engineCommandTypes";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import { buildRemoteAuthWorkflowRequest } from "./engineProtoRemoteAuthMappers";
import {
  buildRemoteRootAdminRequest,
  buildSeedLocalContinuityRequest,
  buildSeedLocalSyncRefusalsRequest,
  buildSeedVerifyLocalRequest,
  mapSeedLocalContinuityResponse,
  mapSeedLocalSyncRefusalsResponse,
  mapSeedVerifyLocalResponse,
  mapTakeRemoteWorkflowResultResponse,
} from "./engineProtoRemoteMappers";
import {
  requireProtoSyncStatus,
  zeroizeBuffers,
} from "./engineProtoSyncMappers";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type { AsyncifyMethods } from "./transport";

export type EngineProtoRemoteMethodKey =
  | "remoteContainerMutation"
  | "remoteAuthWorkflow"
  | "remoteOrgWorkflow"
  | "remoteRootAdmin"
  | "takeRemoteWorkflowResult"
  | "seedLocalContinuity"
  | "seedLocalSyncRefusals"
  | "seedVerifyLocal";

type AllRemoteMethods = EngineDomainMethods & EngineWasmSyncMethods;
type RemoteProtoMethods = Pick<AllRemoteMethods, EngineProtoRemoteMethodKey>;
type AsyncRemoteProtoMethods = AsyncifyMethods<RemoteProtoMethods>;

export function createRemoteProtoMethods(
  clients: EngineProtoClients,
): RemoteProtoMethods {
  return {
    remoteAuthWorkflow(input) {
      const { request, secrets } = buildRemoteAuthWorkflowRequest(input);
      try {
        return requireProtoSyncStatus(
          clients.remote.remoteAuthWorkflow(request).status,
          "RemoteAuthWorkflow",
          "EngineRemoteWorkflowService",
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    remoteContainerMutation(input) {
      return requireProtoSyncStatus(
        clients.remote.remoteContainerMutation({
          paramsJson: JSON.stringify(input),
        }).status,
        "RemoteContainerMutation",
        "EngineRemoteWorkflowService",
      );
    },
    remoteOrgWorkflow(input) {
      return requireProtoSyncStatus(
        clients.remote.remoteOrgWorkflow({
          paramsJson: JSON.stringify(input),
        }).status,
        "RemoteOrgWorkflow",
        "EngineRemoteWorkflowService",
      );
    },
    remoteRootAdmin(input) {
      return requireProtoSyncStatus(
        clients.remote.remoteRootAdmin(buildRemoteRootAdminRequest(input))
          .status,
        "RemoteRootAdmin",
        "EngineRemoteWorkflowService",
      );
    },
    seedLocalContinuity(params) {
      const { request, secrets } = buildSeedLocalContinuityRequest(params);
      try {
        return mapSeedLocalContinuityResponse(
          clients.remote.seedLocalContinuity(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    seedLocalSyncRefusals(params) {
      const { request, secrets } = buildSeedLocalSyncRefusalsRequest(params);
      try {
        return mapSeedLocalSyncRefusalsResponse(
          clients.remote.seedLocalSyncRefusals(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    seedVerifyLocal(params) {
      const { request, secrets } = buildSeedVerifyLocalRequest(params);
      try {
        return mapSeedVerifyLocalResponse(
          clients.remote.seedVerifyLocal(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    takeRemoteWorkflowResult(workflowId, claimToken) {
      return mapTakeRemoteWorkflowResultResponse(
        clients.remote.takeRemoteWorkflowResult({
          claimToken,
          workflowId: toRequiredBigInt(workflowId, "workflowId", true),
        }),
      );
    },
  };
}

export function createAsyncRemoteProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncRemoteProtoMethods {
  return {
    async remoteAuthWorkflow(input) {
      const { request, secrets } = buildRemoteAuthWorkflowRequest(input);
      try {
        const res = await clients.remote.remoteAuthWorkflow(request);
        return requireProtoSyncStatus(
          res.status,
          "RemoteAuthWorkflow",
          "EngineRemoteWorkflowService",
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    async remoteContainerMutation(input) {
      const res = await clients.remote.remoteContainerMutation({
        paramsJson: JSON.stringify(input),
      });
      return requireProtoSyncStatus(
        res.status,
        "RemoteContainerMutation",
        "EngineRemoteWorkflowService",
      );
    },
    async remoteOrgWorkflow(input) {
      const res = await clients.remote.remoteOrgWorkflow({
        paramsJson: JSON.stringify(input),
      });
      return requireProtoSyncStatus(
        res.status,
        "RemoteOrgWorkflow",
        "EngineRemoteWorkflowService",
      );
    },
    async remoteRootAdmin(input) {
      const res = await clients.remote.remoteRootAdmin(
        buildRemoteRootAdminRequest(input),
      );
      return requireProtoSyncStatus(
        res.status,
        "RemoteRootAdmin",
        "EngineRemoteWorkflowService",
      );
    },
    async seedLocalContinuity(params) {
      const { request, secrets } = buildSeedLocalContinuityRequest(params);
      try {
        return mapSeedLocalContinuityResponse(
          await clients.remote.seedLocalContinuity(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    async seedLocalSyncRefusals(params) {
      const { request, secrets } = buildSeedLocalSyncRefusalsRequest(params);
      try {
        return mapSeedLocalSyncRefusalsResponse(
          await clients.remote.seedLocalSyncRefusals(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    async seedVerifyLocal(params) {
      const { request, secrets } = buildSeedVerifyLocalRequest(params);
      try {
        return mapSeedVerifyLocalResponse(
          await clients.remote.seedVerifyLocal(request),
        );
      } finally {
        zeroizeBuffers(secrets);
      }
    },
    async takeRemoteWorkflowResult(workflowId, claimToken) {
      return mapTakeRemoteWorkflowResultResponse(
        await clients.remote.takeRemoteWorkflowResult({
          claimToken,
          workflowId: toRequiredBigInt(workflowId, "workflowId", true),
        }),
      );
    },
  };
}
