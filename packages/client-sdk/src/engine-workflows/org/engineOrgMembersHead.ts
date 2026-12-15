import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  collectEnginePolicySigners,
  type EngineResolvedUserTarget,
  loadEnginePrincipalPolicyHistory,
  parseEngineOrgAuthorityDescriptor,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

export interface EngineLeaveMembersHead {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly principalId: string;
  readonly stateHash: string;
  readonly version: number;
}

function resolveDirectMembersHead(
  readModel: EngineOrgReadModelResult | null,
): EngineLeaveMembersHead | null {
  const memberGroupId = readModel?.state?.memberGroupId ?? null;
  const memberGroup = readModel?.groups.find(
    (group) => group.groupId === memberGroupId,
  );
  const directStateHash =
    memberGroup?.stateHash ?? readModel?.state?.memberGroupStateHash ?? null;
  const directKeyFingerprint =
    memberGroup?.keyFingerprint ??
    readModel?.state?.organizationKeyFingerprint ??
    null;
  if (
    !memberGroupId ||
    !directStateHash ||
    !directKeyFingerprint ||
    memberGroup?.stateVersion === null ||
    memberGroup?.stateVersion === undefined ||
    memberGroup?.keyEpoch === null ||
    memberGroup?.keyEpoch === undefined
  ) {
    return null;
  }
  return {
    keyEpoch: memberGroup.keyEpoch,
    keyFingerprint: directKeyFingerprint,
    principalId: memberGroupId,
    stateHash: directStateHash,
    version: memberGroup.stateVersion,
  };
}

async function resolveDirectoryUserTargets(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly directoryUsers: EngineOrgReadModelResult["directoryUsers"];
}): Promise<Map<string, EngineResolvedUserTarget>> {
  const resolvedTargets = new Map<string, EngineResolvedUserTarget>();
  for (const user of input.directoryUsers) {
    const resolved = await resolveEngineUserEncryptionTarget({
      apiBaseUrl: input.apiBaseUrl,
      cache: resolvedTargets,
      client: input.client,
      expectedSigningKeyFingerprint: user.signingKeyFingerprint,
      useCachedPin: true,
      userId: user.userId,
    }).catch(() => null);
    if (resolved) {
      resolvedTargets.set(user.userId, resolved);
    }
  }
  return resolvedTargets;
}

async function collectMembersHeadSigners(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly directoryUsers: EngineOrgReadModelResult["directoryUsers"];
  readonly tearleads: Tearleads;
  readonly userId: string;
}) {
  const { apiBaseUrl, client, directoryUsers, tearleads, userId } = input;
  const runtime = tearleads.runtime.input();
  const signingKeyPair =
    runtime.crypto.signingKeyPair ?? tearleads.identity.signingKeyPair;
  const signingFingerprint =
    runtime.crypto.signingFingerprint ??
    tearleads.identity.signingFingerprint ??
    "";
  const deviceSigner = runtime.crypto.artifactSigner;
  const resolvedTargets = await resolveDirectoryUserTargets({
    apiBaseUrl,
    client,
    directoryUsers,
  });

  return collectEnginePolicySigners({
    apiBaseUrl,
    callerDeviceSigner: deviceSigner?.publicKey
      ? {
          fingerprint: deviceSigner.fingerprint,
          publicKeyBase64: bytesToBase64(deviceSigner.publicKey),
          userId,
        }
      : null,
    callerRootSigner: {
      signingKeyFingerprint: signingFingerprint,
      signingPublicKeyBase64: signingKeyPair
        ? bytesToBase64(signingKeyPair.signingPublicKey)
        : null,
      userId,
    },
    client,
    directoryUsers,
    resolvedTargets,
  });
}

/**
 * Resolves the verified reserved Members group head for a leave request.
 * Prefers a complete local read-model group entry when present, and falls back
 * to verifying the organization policy authority descriptor (matching the
 * reserved Members group exclusion from `/read-model`'s `groups` lane).
 */
export async function resolveEngineOrganizationMembersHead(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult | null;
  readonly tearleads: Tearleads;
  readonly userId: string;
}): Promise<EngineLeaveMembersHead | null> {
  const { apiBaseUrl, client, organizationId, readModel, tearleads, userId } =
    input;
  const direct = resolveDirectMembersHead(readModel);
  if (direct) {
    return direct;
  }

  const signers = await collectMembersHeadSigners({
    apiBaseUrl,
    client,
    directoryUsers: readModel?.directoryUsers ?? [],
    tearleads,
    userId,
  });
  const orgHistory = await loadEnginePrincipalPolicyHistory({
    client,
    organizationId,
    pinnedStateHash: readModel?.state?.organizationStateHash ?? undefined,
    principalId: organizationId,
    principalType: "organization",
    signers,
  });
  const descriptor = parseEngineOrgAuthorityDescriptor(
    orgHistory.bundle.currentPayload.ciphertext,
  );
  if (descriptor.organizationId !== organizationId) {
    return null;
  }
  const head = descriptor.groupHeads.find(
    (entry) => entry.principalId === descriptor.memberGroupId,
  );
  if (!head) {
    return null;
  }
  return {
    keyEpoch: head.keyEpoch,
    keyFingerprint: head.keyFingerprint,
    principalId: head.principalId,
    stateHash: head.stateHash,
    version: head.version,
  };
}
