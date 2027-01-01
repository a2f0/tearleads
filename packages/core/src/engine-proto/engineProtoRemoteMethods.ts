import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type {
  EngineOpenIdentityKeyPairsInput,
  EngineOpenIdentityResult,
} from "../engine/engineWorkflowTypes";
import type {
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "../engine-wasm/engineWasmSyncTypes";
import type { OpenIdentityResponse } from "../generated/tearleads/engine/v1/identity_pb";
import type { SyncStatus } from "../generated/tearleads/engine/v1/sync_types_pb";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import { buildRemoteAuthWorkflowRequest } from "./engineProtoRemoteAuthMappers";
import { buildRemoteContainerMutationRequest } from "./engineProtoRemoteContainerMappers";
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
import { buildRemoteOrgWorkflowRequest } from "./engineProtoRemoteOrgMappers";
import {
  createServiceRpcBinder,
  type ProtoMethodBindings,
} from "./engineProtoRpc";
import { requireProtoSyncStatus } from "./engineProtoSyncMappers";

export type EngineProtoRemoteMethodKey =
  | "openIdentity"
  | "closeIdentity"
  | "remoteContainerMutation"
  | "remoteAuthWorkflow"
  | "remoteOrgWorkflow"
  | "remoteRootAdmin"
  | "takeRemoteWorkflowResult"
  | "seedLocalContinuity"
  | "seedLocalSyncRefusals"
  | "seedVerifyLocal";

function buildOpenIdentityRequest(keyPairs: EngineOpenIdentityKeyPairsInput) {
  const signingSecretKey = keyPairs.signingSecretKey.slice();
  const encapsulationSecretKey = keyPairs.encapsulationSecretKey.slice();
  return {
    request: {
      keyPairs: {
        encapsulationPublicKey: keyPairs.encapsulationPublicKey,
        encapsulationSecretKey,
        signingPublicKey: keyPairs.signingPublicKey,
        signingSecretKey,
      },
    },
    secrets: [signingSecretKey, encapsulationSecretKey],
  };
}

function mapOpenIdentityResponse(
  res: OpenIdentityResponse,
): EngineOpenIdentityResult {
  return {
    encapsulationFingerprint: res.encapsulationFingerprint,
    signingFingerprint: res.signingFingerprint,
  };
}

type AllRemoteMethods = EngineDomainMethods & EngineWasmSyncMethods;
type RemoteProtoMethods = Pick<AllRemoteMethods, EngineProtoRemoteMethodKey>;

function remoteStatus(method: string) {
  return (res: {
    readonly status?: SyncStatus | undefined;
  }): EngineWasmSyncStatus =>
    requireProtoSyncStatus(res.status, method, "EngineRemoteWorkflowService");
}

export function createRemoteProtoBindings(): ProtoMethodBindings<
  RemoteProtoMethods,
  "identity" | "remote"
> {
  const identity = createServiceRpcBinder("identity");
  const remote = createServiceRpcBinder("remote");
  return {
    ...identity.bind<
      Pick<RemoteProtoMethods, "closeIdentity" | "openIdentity">
    >()({
      closeIdentity: [() => ({}), () => undefined],
      openIdentity: identity.secretRpc(
        "openIdentity",
        buildOpenIdentityRequest,
        mapOpenIdentityResponse,
      ),
    }),
    ...remote.bind<
      Omit<RemoteProtoMethods, "closeIdentity" | "openIdentity">
    >()({
      remoteAuthWorkflow: remote.secretRpc(
        "remoteAuthWorkflow",
        buildRemoteAuthWorkflowRequest,
        remoteStatus("RemoteAuthWorkflow"),
      ),
      remoteContainerMutation: remote.secretRpc(
        "remoteContainerMutation",
        buildRemoteContainerMutationRequest,
        remoteStatus("RemoteContainerMutation"),
      ),
      remoteOrgWorkflow: remote.secretRpc(
        "remoteOrgWorkflow",
        buildRemoteOrgWorkflowRequest,
        remoteStatus("RemoteOrgWorkflow"),
      ),
      remoteRootAdmin: [
        buildRemoteRootAdminRequest,
        remoteStatus("RemoteRootAdmin"),
      ],
      seedLocalContinuity: remote.secretRpc(
        "seedLocalContinuity",
        buildSeedLocalContinuityRequest,
        mapSeedLocalContinuityResponse,
      ),
      seedLocalSyncRefusals: remote.secretRpc(
        "seedLocalSyncRefusals",
        buildSeedLocalSyncRefusalsRequest,
        mapSeedLocalSyncRefusalsResponse,
      ),
      seedVerifyLocal: remote.secretRpc(
        "seedVerifyLocal",
        buildSeedVerifyLocalRequest,
        mapSeedVerifyLocalResponse,
      ),
      takeRemoteWorkflowResult: [
        (workflowId, claimToken) => ({
          claimToken,
          workflowId: toRequiredBigInt(workflowId, "workflowId", true),
        }),
        mapTakeRemoteWorkflowResultResponse,
      ],
    }),
  };
}
