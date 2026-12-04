import type { ApiClient } from "@tearleads/api-client";
import {
  computeUserIdentityBundleFingerprint,
  KeyingVerificationError,
  resolveUserEncryptionKey,
  toFingerprint,
  userDeviceChainMatchesReference,
} from "@tearleads/crypto";
import type {
  CurrentPrincipalMemberEnvelopesResponse,
  PrincipalStateResponse,
} from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../data/keyingProjectionVerification/types";
import { requireOrganizationGroupHead } from "../../data/principalContracts/organizationAuthorityDescriptor";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { loadCurrentOrganizationAuthority } from "../../workflows/organizations/currentOrganizationAuthority";
import type { RosterAdmissionEvidence } from "../../workflows/organizations/memberships/rosterVouchedAdmission";

import type { InternalRuntime } from "../runtime/workflowRuntime";
import { currentOrganizationMutation } from "./principalMutationScope";

/**
 * The server's member envelopes for one state, or null when it has no such
 * state. A response that fails its schema or names another state is served
 * material failing verification, so it surfaces as a `KeyingVerificationError`
 * for incident reporting; other failures stay availability errors.
 */
export async function loadServedStateEnvelopes(
  reader: Pick<ApiClient, "getPrincipalMemberEnvelopesResult">,
  state: Pick<
    PrincipalStateResponse,
    "principalId" | "principalType" | "stateHash"
  >,
): Promise<CurrentPrincipalMemberEnvelopesResponse | null> {
  const result = await reader.getPrincipalMemberEnvelopesResult(
    state.principalType,
    state.principalId,
    state.stateHash,
  );
  if (result.ok) return result.data;
  if (result.kind === "http" && result.status === 404) return null;
  if (result.kind === "shape")
    throw new KeyingVerificationError("invalid_shape", result.message);
  result.report();
  throw new Error(result.message);
}

type AdmissionRuntimeService = Pick<
  InternalRuntime,
  "identityLinks" | "sessionGeneration" | "workflowInput"
>;

async function resolveRosterUserEncryptionKeyFingerprint(input: {
  readonly admittingExecSql: ExecSql;
  readonly reference: {
    readonly userDeviceStateHash: string;
    readonly userKeyEpoch: number;
  };
  readonly runtime: ReturnType<typeof currentOrganizationMutation>["runtime"];
  readonly service: AdmissionRuntimeService;
  readonly userId: string;
}): Promise<string | null> {
  const pin = await input.service.identityLinks.loadAdmissionPin(
    input.userId,
    input.admittingExecSql,
  );
  if (!pin) return null;
  const userDeviceChain =
    input.runtime.resolveTrustedUserIdentity.userDeviceChain;
  if (!userDeviceChain) {
    throw new ProjectionDependencyUnavailableError(
      `User device chain resolver is unavailable for ${input.userId}`,
    );
  }
  const progress = await userDeviceChain(pin.identity, {
    stateHash: input.reference.userDeviceStateHash,
  });
  if (!progress) {
    throw new ProjectionDependencyUnavailableError(
      `User device chain is unavailable for ${input.userId}`,
    );
  }
  const resolved = resolveUserEncryptionKey(
    progress,
    input.reference.userKeyEpoch,
  );
  if (!resolved) return null;
  return userDeviceChainMatchesReference({
    progress,
    reference: {
      userId: input.userId,
      userDeviceStateHash: input.reference.userDeviceStateHash,
      userKeyEpoch: input.reference.userKeyEpoch,
      keyFingerprint: resolved.userEncryptionKeyFingerprint,
    },
  })
    ? resolved.userEncryptionKeyFingerprint
    : null;
}

async function verifyRosterDeviceSigner(input: {
  readonly admittingExecSql: ExecSql;
  readonly claim: {
    readonly deviceId: string;
    readonly signingKeyFingerprint: string;
    readonly stateHash: string;
  };
  readonly runtime: ReturnType<typeof currentOrganizationMutation>["runtime"];
  readonly service: AdmissionRuntimeService;
  readonly userId: string;
}): Promise<boolean> {
  const pin = await input.service.identityLinks.loadAdmissionPin(
    input.userId,
    input.admittingExecSql,
  );
  if (!pin) return false;
  const deviceSigner = input.runtime.resolveTrustedUserIdentity.deviceSigner;
  if (!deviceSigner) {
    throw new ProjectionDependencyUnavailableError(
      `Device signer verifier is unavailable for ${input.userId}`,
    );
  }
  let deviceKey: Uint8Array | null;
  try {
    deviceKey = await deviceSigner(pin.identity, input.claim);
  } catch (error) {
    if (
      error instanceof KeyingVerificationError &&
      error.code === "signer_mismatch"
    ) {
      return false;
    }
    throw error;
  }
  if (!deviceKey) return false;
  return (await toFingerprint(deviceKey)) === input.claim.signingKeyFingerprint;
}

export function createRosterAdmissionEvidence(
  service: AdmissionRuntimeService,
  admittingExecSql: ExecSql,
  organizationId: string,
): RosterAdmissionEvidence | null {
  const { runtime, stillCurrent } = currentOrganizationMutation(service);
  const resolve = runtime.principalPolicies.createCurrentPolicyResolver();
  if (!resolve) return null;
  return {
    async loadCurrentMembers() {
      const authority = await loadCurrentOrganizationAuthority({
        execSql: runtime.infra.execSql,
        organizationId,
        resolveCurrentPolicy: resolve,
        stillCurrent,
      });
      const { memberGroupId } = authority.descriptor;
      const members = await authority.readGroup(memberGroupId);
      assertProjectionVerificationCurrent(members.stillCurrent);
      return {
        projection: members.current.currentProjection,
        envelopes: members.current.currentMemberEnvelopes.envelopes,
        head: requireOrganizationGroupHead(authority.descriptor, memberGroupId),
      };
    },
    async loadHistoryPage(head, beforeVersion) {
      const resolved = await resolve({
        organizationId,
        reference: head,
        preferLocalCurrent: true,
        stillCurrent,
        historyPage: beforeVersion === undefined ? {} : { beforeVersion },
      });
      assertProjectionVerificationCurrent(resolved.stillCurrent);
      if (!resolved.historyPage)
        throw new Error("Verified Members history page is missing");
      return resolved.historyPage;
    },
    async loadPin(userId) {
      const pin = await service.identityLinks.loadAdmissionPin(
        userId,
        admittingExecSql,
      );
      return pin
        ? {
            encapsulationKeyFingerprint:
              pin.identity.encapsulationKeyFingerprint,
            identityBundleFingerprint:
              await computeUserIdentityBundleFingerprint(pin.identity),
            signingKeyFingerprint: pin.identity.signingKeyFingerprint,
            verified: pin.verified,
          }
        : null;
    },
    loadStateEnvelopes: (state) =>
      loadServedStateEnvelopes(runtime.apiClient, state),
    resolveUserEncryptionKeyFingerprint: (userId, reference) =>
      resolveRosterUserEncryptionKeyFingerprint({
        admittingExecSql,
        reference,
        runtime,
        service,
        userId,
      }),
    verifyDeviceSigner: (userId, claim) =>
      verifyRosterDeviceSigner({
        admittingExecSql,
        claim,
        runtime,
        service,
        userId,
      }),
  };
}
