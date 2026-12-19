import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemoteContainerMutationBaseInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type { OrganizationDirectoryAndGroups } from "../../client";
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
import {
  type EngineOrgSigner,
  policyJournalScopeOf,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";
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

async function loadOrSyncOrgReadModel(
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
  if (readModelRes.kind !== "orgReadModel" || !readModelRes.readModel.state) {
    throw new Error("Organization read model is unavailable");
  }
  return readModelRes.readModel;
}

export async function prepareOrgMutationEnv(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Promise<OrgMutationEnv> {
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  const rootSigningFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  const signer =
    runtime.auth.isAuthenticated && userId
      ? await resolveEngineOrgSigner({
          apiBaseUrl,
          client,
          crypto: runtime.crypto,
          rootFingerprint: rootSigningFingerprint,
          userId,
        })
      : null;
  if (
    !organizationId ||
    !userId ||
    !identityTrustDomain ||
    !rootSigningFingerprint ||
    !signer
  ) {
    throw new Error("Organization signing context is unavailable");
  }
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(runtime.crypto),
    organizationId,
    signer: signer.credentials,
    userId,
  });
  const readModel = await loadOrSyncOrgReadModel(
    client,
    organizationId,
    userId,
    tearleads.network.online,
  );
  const readModelCursor =
    readModel.state?.cursor ?? readModel.appliedCursor ?? undefined;
  return {
    apiBaseUrl,
    callerKeys: credentials.callerKeys ?? {},
    client,
    credentials,
    journalScope: policyJournalScopeOf(signer, {
      identityTrustDomain,
      organizationId,
      userId,
    }),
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

export async function resolveTargetsForUsers(
  env: OrgMutationEnv,
  userIds: ReadonlyArray<string>,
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
      useCachedPin: true,
      userId: uid,
    });
    if (!resolved) {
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
