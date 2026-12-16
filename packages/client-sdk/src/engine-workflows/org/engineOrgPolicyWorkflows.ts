import type {
  EngineAuthoredPrincipalMutation,
  EnginePolicyJournalScope,
} from "@tearleads/core/engine-wasm";
import { parseArtifactSigner } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  CommitOrganizationGroupPolicyRequestSchema,
  CreateOrganizationGroupWithPolicyRequestSchema,
  DeleteOrganizationGroupRequestSchema,
} from "@tearleads/validators/request";
import type { Organizations } from "../../client";
import { UnreadablePrincipalMutationError } from "../../data/principals/principalMutationJournalRecord";
import type { AuthoredPrincipalMutation } from "../../data/principals/principalMutationJournalShape";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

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
  const artifactSigner = runtime.crypto.artifactSigner;
  const parsedArtifactSigner = artifactSigner
    ? parseArtifactSigner(artifactSigner.deviceName)
    : null;
  const deviceSigner =
    artifactSigner && parsedArtifactSigner?.kind === "device"
      ? {
          deviceId: parsedArtifactSigner.deviceId,
          fingerprint: artifactSigner.fingerprint,
        }
      : null;
  return {
    scope: {
      ...(deviceSigner ? { deviceSigner } : {}),
      identityTrustDomain,
      organizationId,
      signingFingerprint: deviceSigner
        ? deviceSigner.fingerprint
        : signingFingerprint,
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
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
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
