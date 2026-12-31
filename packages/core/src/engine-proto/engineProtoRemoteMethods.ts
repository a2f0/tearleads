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
import type { AsyncifyMethods } from "../transport";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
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
  requireProtoSyncStatus,
  zeroizeBuffers,
} from "./engineProtoSyncMappers";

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
type AsyncRemoteProtoMethods = AsyncifyMethods<RemoteProtoMethods>;

interface SecretBuiltRequest<TReq> {
  readonly request: TReq;
  readonly secrets: Uint8Array[];
}

function callWithZeroizedSecrets<TReq, TOut>(
  built: SecretBuiltRequest<TReq>,
  run: (request: TReq) => TOut,
): TOut {
  try {
    return run(built.request);
  } finally {
    zeroizeBuffers(built.secrets);
  }
}

async function callAsyncWithZeroizedSecrets<TReq, TOut>(
  build: () => SecretBuiltRequest<TReq>,
  run: (request: TReq) => Promise<TOut>,
): Promise<TOut> {
  const built = build();
  try {
    return await run(built.request);
  } finally {
    zeroizeBuffers(built.secrets);
  }
}

function requireRemoteStatus(
  res: { readonly status?: SyncStatus | undefined },
  method: string,
): EngineWasmSyncStatus {
  return requireProtoSyncStatus(
    res.status,
    method,
    "EngineRemoteWorkflowService",
  );
}

export function createRemoteProtoMethods(
  clients: EngineProtoClients,
): RemoteProtoMethods {
  return {
    closeIdentity() {
      clients.identity.closeIdentity({});
    },
    openIdentity(keyPairs) {
      return callWithZeroizedSecrets(
        buildOpenIdentityRequest(keyPairs),
        (req) => mapOpenIdentityResponse(clients.identity.openIdentity(req)),
      );
    },
    remoteAuthWorkflow(input) {
      return callWithZeroizedSecrets(
        buildRemoteAuthWorkflowRequest(input),
        (req) =>
          requireRemoteStatus(
            clients.remote.remoteAuthWorkflow(req),
            "RemoteAuthWorkflow",
          ),
      );
    },
    remoteContainerMutation(input) {
      return callWithZeroizedSecrets(
        buildRemoteContainerMutationRequest(input),
        (req) =>
          requireRemoteStatus(
            clients.remote.remoteContainerMutation(req),
            "RemoteContainerMutation",
          ),
      );
    },
    remoteOrgWorkflow(input) {
      return callWithZeroizedSecrets(
        buildRemoteOrgWorkflowRequest(input),
        (req) =>
          requireRemoteStatus(
            clients.remote.remoteOrgWorkflow(req),
            "RemoteOrgWorkflow",
          ),
      );
    },
    remoteRootAdmin(input) {
      return requireRemoteStatus(
        clients.remote.remoteRootAdmin(buildRemoteRootAdminRequest(input)),
        "RemoteRootAdmin",
      );
    },
    seedLocalContinuity(params) {
      return callWithZeroizedSecrets(
        buildSeedLocalContinuityRequest(params),
        (req) =>
          mapSeedLocalContinuityResponse(
            clients.remote.seedLocalContinuity(req),
          ),
      );
    },
    seedLocalSyncRefusals(params) {
      return callWithZeroizedSecrets(
        buildSeedLocalSyncRefusalsRequest(params),
        (req) =>
          mapSeedLocalSyncRefusalsResponse(
            clients.remote.seedLocalSyncRefusals(req),
          ),
      );
    },
    seedVerifyLocal(params) {
      return callWithZeroizedSecrets(
        buildSeedVerifyLocalRequest(params),
        (req) =>
          mapSeedVerifyLocalResponse(clients.remote.seedVerifyLocal(req)),
      );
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
    async closeIdentity() {
      await clients.identity.closeIdentity({});
    },
    openIdentity(keyPairs) {
      return callAsyncWithZeroizedSecrets(
        () => buildOpenIdentityRequest(keyPairs),
        async (req) =>
          mapOpenIdentityResponse(await clients.identity.openIdentity(req)),
      );
    },
    remoteAuthWorkflow(input) {
      return callAsyncWithZeroizedSecrets(
        () => buildRemoteAuthWorkflowRequest(input),
        async (req) =>
          requireRemoteStatus(
            await clients.remote.remoteAuthWorkflow(req),
            "RemoteAuthWorkflow",
          ),
      );
    },
    remoteContainerMutation(input) {
      return callAsyncWithZeroizedSecrets(
        () => buildRemoteContainerMutationRequest(input),
        async (req) =>
          requireRemoteStatus(
            await clients.remote.remoteContainerMutation(req),
            "RemoteContainerMutation",
          ),
      );
    },
    remoteOrgWorkflow(input) {
      return callAsyncWithZeroizedSecrets(
        () => buildRemoteOrgWorkflowRequest(input),
        async (req) =>
          requireRemoteStatus(
            await clients.remote.remoteOrgWorkflow(req),
            "RemoteOrgWorkflow",
          ),
      );
    },
    async remoteRootAdmin(input) {
      return requireRemoteStatus(
        await clients.remote.remoteRootAdmin(
          buildRemoteRootAdminRequest(input),
        ),
        "RemoteRootAdmin",
      );
    },
    seedLocalContinuity(params) {
      return callAsyncWithZeroizedSecrets(
        () => buildSeedLocalContinuityRequest(params),
        async (req) =>
          mapSeedLocalContinuityResponse(
            await clients.remote.seedLocalContinuity(req),
          ),
      );
    },
    seedLocalSyncRefusals(params) {
      return callAsyncWithZeroizedSecrets(
        () => buildSeedLocalSyncRefusalsRequest(params),
        async (req) =>
          mapSeedLocalSyncRefusalsResponse(
            await clients.remote.seedLocalSyncRefusals(req),
          ),
      );
    },
    seedVerifyLocal(params) {
      return callAsyncWithZeroizedSecrets(
        () => buildSeedVerifyLocalRequest(params),
        async (req) =>
          mapSeedVerifyLocalResponse(await clients.remote.seedVerifyLocal(req)),
      );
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
