import type {
  EnginePolicyJournalScope,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import type { OrganizationDirectoryAndGroups } from "../../client";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  buildSyncCredentialsPayload,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  type SyncInstallCredentialsPayload,
} from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { hydrateEngineCustomGroupNames } from "./engineGroupNameHydration";
import { syncEngineOrgReadModelOnce } from "./engineOrgQueries";
import { projectEngineDirectoryAndGroups } from "./engineOrgReadModelAdapter";
import { policyJournalScopeOf } from "./engineOrgSigner";
import {
  resolvePolicyReader,
  resolvePolicyReaderSigners,
} from "./enginePolicyReader";

export interface OrgMutationEnv {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly credentials: SyncInstallCredentialsPayload;
  readonly journalScope: EnginePolicyJournalScope;
  readonly organizationId: string;
  readonly readModelCursor: string | undefined;
  readonly tearleads: Tearleads;
  readonly userId: string;
}

/** The stored read model, or null if there is none and none could be synced. */
export async function findOrSyncOrgReadModel(
  client: EngineClient,
  organizationId: string,
  userId: string,
  online: boolean,
) {
  let readModelRes = await client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: userId,
  });
  if (
    (readModelRes.kind !== "orgReadModel" || !readModelRes.readModel.state) &&
    online
  ) {
    await syncEngineOrgReadModelOnce(client, organizationId, userId, {
      onlyIfMissing: true,
    }).catch(() => undefined);
    readModelRes = await client.dispatch({
      method: "getOrgReadModel",
      organizationId,
      requesterUserId: userId,
    });
  }
  return readModelRes.kind === "orgReadModel" && readModelRes.readModel.state
    ? readModelRes.readModel
    : null;
}

/**
 * Finds out what became of the change that is saved under `scope`, so that the next one
 * can be made: the same request goes out again, and the organization's signed history
 * settles it if the server refuses it. Returns whether there was one.
 */
export async function settleSavedGroupChange(
  client: EngineClient,
  journal: {
    readonly scope: EnginePolicyJournalScope;
    readonly signingPublicKeyBase64: string;
  },
  readSigners: () => Promise<
    ReadonlyArray<EngineRemotePolicyHistorySignerInput>
  >,
): Promise<boolean> {
  const saved = await client.dispatch({
    method: "getPolicyJournalStatus",
    ...journal,
  });
  if (saved.kind !== "policyJournalStatus" || saved.status.status === "empty") {
    return false;
  }
  try {
    const outcome = await runEngineRemoteOrgWorkflow(client, {
      operation: "policyJournalRecover",
      ...journal,
      signers: await readSigners(),
    });
    if (readRecordField(outcome, "outcome") !== "outcome_unknown") return true;
    throw new Error(
      readNonEmptyString(readRecordField(outcome, "error")) ??
        "The server gave no answer",
    );
  } catch (cause) {
    throw new PendingPrincipalMutationError({ cause });
  }
}

export async function prepareOrgMutationEnv(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Promise<OrgMutationEnv> {
  const reader = await resolvePolicyReader({ apiBaseUrl, client, tearleads });
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!reader || !identityTrustDomain) {
    throw new Error("Organization signing context is unavailable");
  }
  const { organizationId, runtime, signer, userId } = reader;
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(runtime.crypto),
    organizationId,
    signer: signer.credentials,
    userId,
  });
  const journalScope = policyJournalScopeOf(signer, {
    identityTrustDomain,
    organizationId,
    userId,
  });
  const settled = await settleSavedGroupChange(
    client,
    {
      scope: journalScope,
      signingPublicKeyBase64: signer.publicKeyBase64,
    },
    () => resolvePolicyReaderSigners({ ...reader, apiBaseUrl, client }),
  );
  if (settled && tearleads.network.online) {
    // The user sees what became of it, even if the next change is refused.
    await syncEngineOrgReadModelOnce(client, organizationId, userId).catch(
      () => undefined,
    );
  }
  const readModel = await findOrSyncOrgReadModel(
    client,
    organizationId,
    userId,
    tearleads.network.online,
  );
  if (!readModel) throw new Error("Organization read model is unavailable");
  const readModelCursor =
    readModel.state?.cursor ?? readModel.appliedCursor ?? undefined;
  return {
    apiBaseUrl,
    client,
    credentials,
    journalScope,
    organizationId,
    readModelCursor,
    tearleads,
    userId,
  };
}

/** The server's answer to a change, or the reason why there is none, as an error. */
export function assertJournalCommitted(
  outcome: Readonly<Record<string, unknown>>,
  operation: string,
  fallbackMessage: string,
): Readonly<Record<string, unknown>> {
  if (readRecordField(outcome, "outcome") === "committed") {
    const response = readRecordField(outcome, "response");
    if (isPlainRecord(response)) return response;
  }
  const errMsg = readNonEmptyString(readRecordField(outcome, "error"));
  if (
    readRecordField(outcome, "outcome") === "outcome_unknown" ||
    readRecordField(outcome, "serverMayHaveCommitted") === true
  ) {
    throw new PrincipalMutationOutcomeUnknownError(
      errMsg ? { cause: new Error(errMsg) } : undefined,
    );
  }
  const status = readRecordField(outcome, "status");
  throw new EngineRemoteWorkflowError(errMsg ?? fallbackMessage, {
    errorCode: readNonEmptyString(readRecordField(outcome, "errorCode")),
    operation,
    status: typeof status === "number" ? status : null,
  });
}

async function readOrganizationAgain(
  env: OrgMutationEnv,
  readModelApplied: boolean,
): Promise<OrganizationDirectoryAndGroups | null> {
  if (!readModelApplied) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await runEngineRemoteOrgWorkflow(env.client, {
          operation: "syncReadModel",
          organizationId: env.organizationId,
          requesterUserId: env.userId,
        });
        break;
      } catch (error: unknown) {
        if (attempt === 1) throw error;
      }
    }
  }
  const nextRes = await env.client.dispatch({
    method: "getOrgReadModel",
    organizationId: env.organizationId,
    requesterUserId: env.userId,
  });
  if (nextRes.kind !== "orgReadModel") return null;
  const projected = projectEngineDirectoryAndGroups(
    nextRes.readModel,
    env.userId,
  );
  return projected
    ? hydrateEngineCustomGroupNames({
        apiBaseUrl: env.apiBaseUrl,
        client: env.client,
        directory: projected,
        tearleads: env.tearleads,
      })
    : null;
}

/**
 * The organization after a change that the server has already made. If it cannot be read,
 * that is only logged, or the change would look as if it had failed. The result is
 * `undefined` then, and the page reads the organization itself.
 */
export async function reconcileAfterOrgMutation(
  env: OrgMutationEnv,
  readModelApplied: boolean,
): Promise<OrganizationDirectoryAndGroups | null | undefined> {
  try {
    return await readOrganizationAgain(env, readModelApplied);
  } catch (error: unknown) {
    env.tearleads.logError(
      "Failed to refresh organization read model after a change",
      error,
    );
    return undefined;
  }
}
