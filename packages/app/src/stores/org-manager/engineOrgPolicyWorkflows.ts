import {
  type AuthoredPrincipalMutation,
  type EngineClient,
  type OrganizationGroupPolicyHistory,
  type OrganizationPolicyHistory,
  type Organizations,
  type Tearleads,
  UnreadablePrincipalMutationError,
} from "@tearleads/client-sdk";
import type {
  EngineAuthoredPrincipalMutation,
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  CommitOrganizationGroupPolicyRequestSchema,
  CreateOrganizationGroupWithPolicyRequestSchema,
  DeleteOrganizationGroupRequestSchema,
} from "@tearleads/validators/request";
import { resolveCanonicalApiOrigin } from "../../providers/engine/engineLiveSyncCredentials";
import {
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../../providers/engine/engineRemoteWorkflow";

function buildPolicyHistorySigners(
  tearleads: Tearleads,
): EngineRemotePolicyHistorySignerInput[] {
  const runtime = tearleads.runtime.input();
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  if (!userId) return [];
  const signers: EngineRemotePolicyHistorySignerInput[] = [];
  const rootPublicKey =
    runtime.crypto.signingKeyPair?.signingPublicKey ??
    tearleads.identity.signingKeyPair?.signingPublicKey ??
    tearleads.identity.rootIdentity?.signingPublicKey ??
    null;
  if (rootPublicKey) {
    signers.push({
      signingPublicKeyBase64: bytesToBase64(rootPublicKey),
      userId,
    });
  }
  const devicePublicKey = runtime.crypto.artifactSigner?.publicKey ?? null;
  if (devicePublicKey) {
    const b64 = bytesToBase64(devicePublicKey);
    if (!signers.some((entry) => entry.signingPublicKeyBase64 === b64)) {
      signers.push({
        signingPublicKeyBase64: b64,
        userId,
      });
    }
  }
  return signers;
}

interface VerifiedPolicyHistoryHead {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly principalId: string;
  readonly stateHash: string;
  readonly version: number;
}

function parseVerifiedHead(value: unknown): VerifiedPolicyHistoryHead | null {
  if (!isPlainRecord(value)) return null;
  const principalId = readRecordField(value, "principalId");
  const stateHash = readRecordField(value, "stateHash");
  const version = readRecordField(value, "version");
  const keyEpoch = readRecordField(value, "keyEpoch");
  const keyFingerprint = readRecordField(value, "keyFingerprint");
  if (
    typeof principalId !== "string" ||
    typeof stateHash !== "string" ||
    typeof version !== "number" ||
    typeof keyEpoch !== "number"
  ) {
    return null;
  }
  return {
    keyEpoch,
    keyFingerprint: typeof keyFingerprint === "string" ? keyFingerprint : "",
    principalId,
    stateHash,
    version,
  };
}

async function fetchVerifiedPolicyHeadEntry(input: {
  readonly client: EngineClient;
  readonly memberCount: number;
  readonly organizationId: string;
  readonly pinnedStateHash: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly readModel: EngineOrgReadModelResult | null;
  readonly tearleads: Tearleads;
}) {
  const signers = buildPolicyHistorySigners(input.tearleads);
  if (signers.length === 0) return null;
  const data = await runEngineRemoteOrgWorkflow(input.client, {
    operation: "loadPolicyHistory",
    organizationId: input.organizationId,
    ...(input.pinnedStateHash
      ? { pinnedStateHash: input.pinnedStateHash }
      : {}),
    principalId: input.principalId,
    principalType: input.principalType,
    signers,
  });
  const head = parseVerifiedHead(readRecordField(data, "head"));
  if (!head) return null;
  const timestamp =
    input.readModel?.state?.updatedAt ?? new Date().toISOString();
  return {
    changes: [],
    createdAt: timestamp,
    keyEpoch: head.keyEpoch,
    memberCount: input.memberCount,
    signedAt: timestamp,
    signerUserId: input.tearleads.session.userId ?? "",
    signerUserKeyFingerprint: head.keyFingerprint,
    stateHash: head.stateHash,
    version: head.version,
  };
}

export async function loadEngineOrganizationPolicyHistory(input: {
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult | null;
  readonly tearleads: Tearleads;
}): Promise<OrganizationPolicyHistory | null> {
  const { client, organizationId, readModel, tearleads } = input;
  const entry = await fetchVerifiedPolicyHeadEntry({
    client,
    memberCount:
      readModel?.state?.organizationMemberCount ??
      readModel?.directoryUsers.length ??
      0,
    organizationId,
    pinnedStateHash: readModel?.state?.organizationStateHash ?? undefined,
    principalId: organizationId,
    principalType: "organization",
    readModel,
    tearleads,
  });
  if (!entry) return null;
  return {
    entries: [{ ...entry, groupChanges: null }],
    nextBeforeVersion: null,
    organizationId,
    principalId: organizationId,
    principalType: "organization",
  };
}

export async function loadEngineGroupPolicyHistory(input: {
  readonly client: EngineClient;
  readonly groupId: string;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult | null;
  readonly tearleads: Tearleads;
}): Promise<OrganizationGroupPolicyHistory | null> {
  const { client, groupId, organizationId, readModel, tearleads } = input;
  const group = readModel?.groups.find((item) => item.groupId === groupId);
  const entry = await fetchVerifiedPolicyHeadEntry({
    client,
    memberCount:
      group?.memberCount ??
      readModel?.groupMembers.filter((m) => m.groupId === groupId).length ??
      0,
    organizationId,
    pinnedStateHash: group?.stateHash ?? undefined,
    principalId: groupId,
    principalType: "group",
    readModel,
    tearleads,
  });
  if (!entry) return null;
  return {
    entries: [entry],
    groupId,
    nextBeforeVersion: null,
    organizationId,
    principalId: groupId,
    principalType: "group",
  };
}

function resolvePolicyJournalContext(
  tearleads: Tearleads,
  apiBaseUrl: string,
  organizationId: string,
): {
  readonly scope: EnginePolicyJournalScope;
  readonly signingPublicKeyBase64: string;
} | null {
  const runtime = tearleads.runtime.input();
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const signingFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  const signingPublicKey =
    runtime.crypto.artifactSigner?.publicKey ??
    runtime.crypto.signingKeyPair?.signingPublicKey ??
    tearleads.identity.signingKeyPair?.signingPublicKey ??
    null;
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (
    !userId ||
    !signingFingerprint ||
    !signingPublicKey ||
    !identityTrustDomain
  ) {
    return null;
  }
  const deviceSigner = runtime.crypto.artifactSigner
    ? {
        deviceId: runtime.crypto.artifactSigner.deviceName,
        fingerprint: runtime.crypto.artifactSigner.fingerprint,
      }
    : null;
  return {
    scope: {
      ...(deviceSigner ? { deviceSigner } : {}),
      identityTrustDomain,
      organizationId,
      signingFingerprint,
      userId,
    },
    signingPublicKeyBase64: bytesToBase64(signingPublicKey),
  };
}

function toEngineMutation(
  mutation: AuthoredPrincipalMutation,
): EngineAuthoredPrincipalMutation {
  return {
    groupId: mutation.groupId,
    kind: mutation.kind,
    request: { ...mutation.request },
  };
}

function parseEngineAuthoredMutation(
  mutation: EngineAuthoredPrincipalMutation,
): AuthoredPrincipalMutation {
  if (mutation.kind === "group-create") {
    return {
      groupId: mutation.groupId,
      kind: "group-create",
      request: CreateOrganizationGroupWithPolicyRequestSchema.parse(
        mutation.request,
      ),
    };
  }
  if (mutation.kind === "group-delete") {
    return {
      groupId: mutation.groupId,
      kind: "group-delete",
      request: DeleteOrganizationGroupRequestSchema.parse(mutation.request),
    };
  }
  return {
    groupId: mutation.groupId,
    kind: "compound",
    request: CommitOrganizationGroupPolicyRequestSchema.parse(mutation.request),
  };
}

async function retryEnginePendingPolicyMutation(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  organizationId: string,
): Promise<void> {
  const ctx = resolvePolicyJournalContext(
    tearleads,
    apiBaseUrl,
    organizationId,
  );
  if (!ctx) {
    throw new Error("Organization signing context is unavailable");
  }
  const readModelRes = await client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: ctx.scope.userId,
  });
  const readModel =
    readModelRes.kind === "orgReadModel" ? readModelRes.readModel : null;
  const readModelCursor =
    readModel?.state?.cursor ?? readModel?.appliedCursor ?? undefined;
  const outcome = await runEngineRemoteOrgWorkflow(client, {
    operation: "policyJournalRecover",
    ...(readModelCursor ? { readModelCursor } : {}),
    scope: ctx.scope,
    signingPublicKeyBase64: ctx.signingPublicKeyBase64,
  });
  if (readRecordField(outcome, "outcome") === "outcome_unknown") {
    const outcomeError = readRecordField(outcome, "error");
    throw new Error(
      typeof outcomeError === "string"
        ? outcomeError
        : "Pending policy mutation outcome is unknown.",
    );
  }
}

export function createEnginePolicyJournalActions(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Pick<
  Organizations,
  | "abandonPendingPolicyMutation"
  | "discardUnreadablePolicyMutation"
  | "readPendingPolicyMutation"
  | "retryPendingPolicyMutation"
> {
  return {
    async abandonPendingPolicyMutation(input) {
      const ctx = resolvePolicyJournalContext(
        tearleads,
        apiBaseUrl,
        input.organizationId,
      );
      if (!ctx) return false;
      const response = await client.dispatch({
        method: "abandonPolicyJournal",
        params: {
          acknowledgeUnknownOutcome: input.acknowledgeUnknownOutcome,
          expectedMutation: toEngineMutation(input.mutation),
          scope: ctx.scope,
          signingPublicKeyBase64: ctx.signingPublicKeyBase64,
        },
      });
      return response.kind === "policyJournalAbandoned"
        ? response.abandoned
        : false;
    },
    async discardUnreadablePolicyMutation(input) {
      const ctx = resolvePolicyJournalContext(
        tearleads,
        apiBaseUrl,
        input.organizationId,
      );
      if (!ctx) return false;
      const response = await client.dispatch({
        method: "discardUnreadablePolicyJournal",
        params: {
          acknowledgeUnknownOutcome: input.acknowledgeUnknownOutcome,
          expectedRecordId: input.recordId,
          scope: ctx.scope,
          signingPublicKeyBase64: ctx.signingPublicKeyBase64,
        },
      });
      return response.kind === "policyJournalDiscarded"
        ? response.discarded
        : false;
    },
    async readPendingPolicyMutation(organizationId) {
      const ctx = resolvePolicyJournalContext(
        tearleads,
        apiBaseUrl,
        organizationId,
      );
      if (!ctx) return null;
      const response = await client.dispatch({
        method: "getPolicyJournalStatus",
        scope: ctx.scope,
        signingPublicKeyBase64: ctx.signingPublicKeyBase64,
      });
      if (response.kind !== "policyJournalStatus") return null;
      if (response.status.status === "empty") return null;
      if (response.status.status === "unreadable") {
        throw new UnreadablePrincipalMutationError(
          response.status.recordId,
          response.status.reason,
        );
      }
      return parseEngineAuthoredMutation(response.status.mutation);
    },
    retryPendingPolicyMutation: (organizationId) =>
      retryEnginePendingPolicyMutation(
        client,
        tearleads,
        apiBaseUrl,
        organizationId,
      ),
  };
}
