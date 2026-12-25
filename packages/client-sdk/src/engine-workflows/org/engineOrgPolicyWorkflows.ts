import type {
  EngineAuthoredPrincipalMutation,
  EnginePolicyJournalScope,
} from "@tearleads/core/engine-wasm";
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
  readAfterExclusiveWorkflows,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  OwnDeviceError,
  policyJournalScopeOf,
  resolveEngineOrgSigner,
  resolveRootOrgSigner,
} from "./engineOrgSigner";
import {
  resolvePolicyReader,
  resolvePolicyReaderSigners,
} from "./enginePolicyReader";

interface PolicyJournalContext {
  readonly scope: EnginePolicyJournalScope;
  readonly signingPublicKeyBase64: string;
}

/**
 * The journals that may hold a commit of this install, the current one first.
 * Each is kept under the key that signed it. An install that holds the root key
 * signed with that key before its enrolled device did, so a commit it left
 * unfinished is under the root key.
 *
 * The root key's journal does not hold up the device's, as another device's would
 * not. The server answers a resent commit with its first outcome, and refuses one
 * that does not follow the current state.
 */
async function resolvePolicyJournalContexts(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  organizationId: string,
  purpose: "inspect" | "send",
): Promise<readonly PolicyJournalContext[]> {
  const runtime = tearleads.runtime.input();
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!userId || !identityTrustDomain) return [];
  const rootFingerprint = tearleads.identity.signingFingerprint;
  const crypto = runtime.crypto.signingKeyPair
    ? runtime.crypto
    : tearleads.identity;
  const current = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto,
    rootFingerprint,
    userId,
  }).catch((error: unknown) => {
    // It sends nothing more, but can still drop what the root key left.
    if (purpose === "inspect" && error instanceof OwnDeviceError) {
      return null;
    }
    throw error;
  });
  const root =
    current && !current.deviceId
      ? null
      : await resolveRootOrgSigner(crypto, rootFingerprint);
  return [current, root].flatMap((signer) =>
    signer
      ? [
          {
            scope: policyJournalScopeOf(signer, {
              identityTrustDomain,
              organizationId,
              userId,
            }),
            signingPublicKeyBase64: signer.publicKeyBase64,
          },
        ]
      : [],
  );
}

/** The journal that holds a commit, and what it holds. */
async function findPolicyJournalEntry(
  client: EngineClient,
  contexts: readonly PolicyJournalContext[],
) {
  for (const context of contexts) {
    const response = await client.dispatch({
      method: "getPolicyJournalStatus",
      ...context,
    });
    if (
      response.kind === "policyJournalStatus" &&
      response.status.status !== "empty"
    ) {
      return { context, status: response.status };
    }
  }
  return null;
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
  const contexts = await resolvePolicyJournalContexts(
    client,
    tearleads,
    apiBaseUrl,
    organizationId,
    "send",
  );
  const ctx =
    (await findPolicyJournalEntry(client, contexts))?.context ?? contexts[0];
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
  const reader = await resolvePolicyReader({ apiBaseUrl, client, tearleads });
  const outcome = await runEngineRemoteOrgWorkflow(client, {
    operation: "policyJournalRecover",
    ...(readModelCursor ? { readModelCursor } : {}),
    scope: ctx.scope,
    ...(reader
      ? {
          signers: await resolvePolicyReaderSigners({
            ...reader,
            apiBaseUrl,
            client,
          }),
        }
      : {}),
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
  const contextsOf = (organizationId: string) =>
    resolvePolicyJournalContexts(
      client,
      tearleads,
      apiBaseUrl,
      organizationId,
      "inspect",
    );
  const findEntry = async (organizationId: string) =>
    findPolicyJournalEntry(client, await contextsOf(organizationId));
  return {
    async abandonPendingPolicyMutation(input) {
      const entry = await findEntry(input.organizationId);
      if (!entry) return false;
      const response = await client.dispatch({
        method: "abandonPolicyJournal",
        params: {
          ...entry.context,
          acknowledgeUnknownOutcome: input.acknowledgeUnknownOutcome,
          expectedMutation: toEngineMutation(input.mutation),
        },
      });
      return response.kind === "policyJournalAbandoned"
        ? response.abandoned
        : false;
    },
    async discardUnreadablePolicyMutation(input) {
      const entry = await findEntry(input.organizationId);
      if (!entry) return false;
      const response = await client.dispatch({
        method: "discardUnreadablePolicyJournal",
        params: {
          ...entry.context,
          acknowledgeUnknownOutcome: input.acknowledgeUnknownOutcome,
          expectedRecordId: input.recordId,
        },
      });
      return response.kind === "policyJournalDiscarded"
        ? response.discarded
        : false;
    },
    async readPendingPolicyMutation(organizationId) {
      const contexts = await contextsOf(organizationId);
      // A change that is under way, such as a share from Explorer, is saved as well.
      const entry = await readAfterExclusiveWorkflows(client, () =>
        findPolicyJournalEntry(client, contexts),
      );
      if (!entry) return null;
      const { status } = entry;
      if (status.status === "unreadable") {
        throw new UnreadablePrincipalMutationError(
          status.recordId,
          status.reason,
        );
      }
      return parseEngineAuthoredMutation(status.mutation);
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
