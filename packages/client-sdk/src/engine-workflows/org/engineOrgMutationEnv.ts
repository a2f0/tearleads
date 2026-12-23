import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemoteContainerMutationBaseInput,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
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
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { hydrateEngineCustomGroupNames } from "./engineGroupNameHydration";
import { syncEngineOrgReadModelOnce } from "./engineOrgQueries";
import { projectEngineDirectoryAndGroups } from "./engineOrgReadModelAdapter";
import { type EngineOrgSigner, policyJournalScopeOf } from "./engineOrgSigner";
import {
  resolvePolicyReader,
  resolvePolicyReaderSigners,
} from "./enginePolicyReader";
import {
  type EngineResolvedUserTarget,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

export interface OrgMutationEnv {
  readonly apiBaseUrl: string;
  readonly callerKeys: NonNullable<
    EngineRemoteContainerMutationBaseInput["callerKeys"]
  >;
  readonly client: EngineClient;
  readonly credentials: SyncInstallCredentialsPayload;
  readonly journalScope: EnginePolicyJournalScope;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
  readonly readModelCursor: string | undefined;
  readonly rootSigningFingerprint: string;
  readonly rootSigningPublicKeyBase64: string | null;
  readonly signer: EngineOrgSigner;
  readonly targetCache: Map<string, EngineResolvedUserTarget>;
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
 * settles it if the server refuses it. Returns whether there was one. The policies of its
 * group may be newer than the ones that the caller has loaded.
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
  const { organizationId, rootSigningFingerprint, runtime, signer, userId } =
    reader;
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
  await settleSavedGroupChange(
    client,
    {
      scope: journalScope,
      signingPublicKeyBase64: signer.publicKeyBase64,
    },
    () => resolvePolicyReaderSigners({ ...reader, apiBaseUrl, client }),
  );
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
    callerKeys: credentials.callerKeys ?? {},
    client,
    credentials,
    journalScope,
    organizationId,
    readModel,
    readModelCursor,
    rootSigningFingerprint,
    rootSigningPublicKeyBase64: runtime.crypto.signingKeyPair
      ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
      : null,
    signer,
    targetCache: new Map(),
    tearleads,
    userId,
  };
}

/**
 * Whom to wrap a key for. People whom a folder is shared with are `"known"` or left
 * out: the engine reads the others itself, by what the folder names of them.
 */
export async function resolveTargetsForUsers(
  env: OrgMutationEnv,
  userIds: ReadonlyArray<string>,
  wanted: "all" | "known" = "all",
): Promise<EngineResolvedUserTarget[]> {
  const dirFpByUser = new Map<string, string | null>(
    env.readModel.directoryUsers.map((u) => [
      u.userId,
      u.signingKeyFingerprint,
    ]),
  );
  const unique = [...new Set(userIds)];
  const out: EngineResolvedUserTarget[] = [];
  for (const uid of unique) {
    const expectedFp =
      uid === env.userId
        ? env.rootSigningFingerprint
        : (dirFpByUser.get(uid) ?? null);
    const resolved = await resolveEngineUserEncryptionTarget({
      apiBaseUrl: env.apiBaseUrl,
      cache: env.targetCache,
      client: env.client,
      expectedSigningKeyFingerprint: expectedFp,
      organizationId: env.organizationId,
      useCachedPin: true,
      userId: uid,
    });
    if (!resolved) {
      if (wanted === "known") continue;
      throw new Error(`User encryption target is unavailable for ${uid}`);
    }
    out.push(resolved);
  }
  return out;
}

export function assertJournalCommitted(
  outcome: Readonly<Record<string, unknown>>,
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
  throw new Error(errMsg ?? fallbackMessage);
}

export async function reconcileAfterOrgMutation(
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
