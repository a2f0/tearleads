import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
  Tearleads,
} from "@tearleads/client-sdk";
import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemoteGroupCommitRematInput,
  EngineRemoteJournalSubmissionInput,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { ensureAuthenticatedEngineSyncSession } from "../../providers/engine/engineAuthSessionHelpers";
import { hydrateEngineCustomGroupNames } from "../../providers/engine/engineGroupNameHydration";
import {
  buildSyncCredentialsPayload,
  type ExplicitSyncInstallCredentialsPayload,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "../../providers/engine/engineLiveSyncCredentials";
import { projectEngineDirectoryAndGroups } from "../../providers/engine/engineOrgReadModelAdapter";
import {
  type EngineResolvedUserTarget,
  resolveEngineUserEncryptionTarget,
} from "../../providers/engine/enginePolicyResolution";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../../providers/engine/engineRemoteWorkflow";
import type { EnginePolicySigner } from "./engineOrgPolicyBuilders";

export interface OrgMutationEnv {
  readonly apiBaseUrl: string;
  readonly callerKeys: NonNullable<
    EngineRemoteGroupCommitRematInput["callerKeys"]
  >;
  readonly client: EngineClient;
  readonly credentials: ExplicitSyncInstallCredentialsPayload;
  readonly journalScope: EnginePolicyJournalScope;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
  readonly readModelCursor: string | undefined;
  readonly rootSigningFingerprint: string;
  readonly rootSigningPublicKeyBase64: string | null;
  readonly signer: EnginePolicySigner;
  readonly targetCache: Map<string, EngineResolvedUserTarget>;
  readonly tearleads: Tearleads;
  readonly unwrapSecretKeys: ReadonlyArray<Uint8Array>;
  readonly userId: string;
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
  const liveSigner = resolveSignerMaterial(
    runtime.crypto,
    rootSigningFingerprint,
  );
  if (
    !runtime.auth.isAuthenticated ||
    !organizationId ||
    !userId ||
    !identityTrustDomain ||
    !rootSigningFingerprint ||
    !liveSigner
  ) {
    throw new Error("Organization signing context is unavailable");
  }
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const unwrapSecretKeys = resolveEncryptionSecretKeys(runtime.crypto);
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: unwrapSecretKeys,
    organizationId,
    signer: liveSigner,
    userId,
  });
  const signerFingerprint = await toFingerprint(liveSigner.publicKey);
  const deviceSigner = runtime.crypto.artifactSigner
    ? {
        deviceId: runtime.crypto.artifactSigner.deviceName,
        fingerprint: runtime.crypto.artifactSigner.fingerprint,
      }
    : null;
  const readModelRes = await client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: userId,
  });
  if (readModelRes.kind !== "orgReadModel" || !readModelRes.readModel.state) {
    throw new Error("Organization read model is unavailable");
  }
  const readModel = readModelRes.readModel;
  const readModelCursor =
    readModel.state?.cursor ?? readModel.appliedCursor ?? undefined;
  return {
    apiBaseUrl,
    callerKeys: credentials.callerKeys ?? {},
    client,
    credentials,
    journalScope: {
      ...(deviceSigner ? { deviceSigner } : {}),
      identityTrustDomain,
      organizationId,
      signingFingerprint: rootSigningFingerprint,
      userId,
    },
    organizationId,
    readModel,
    readModelCursor,
    rootSigningFingerprint,
    rootSigningPublicKeyBase64: runtime.crypto.signingKeyPair
      ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
      : null,
    signer: {
      deviceId: deviceSigner ? deviceSigner.deviceId : "root",
      signingFingerprint: signerFingerprint,
      signingPrivateKey: liveSigner.secretKey,
      signingPublicKey: liveSigner.publicKey,
      userId,
    },
    targetCache: new Map(),
    tearleads,
    unwrapSecretKeys,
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

export function resolveCachedTargets(
  env: OrgMutationEnv,
  ids: ReadonlyArray<string>,
): EngineResolvedUserTarget[] {
  return ids.map((id) => {
    const target = env.targetCache.get(id);
    if (!target) {
      throw new Error(`Missing target for ${id}`);
    }
    return target;
  });
}

export function buildOrgJournalSubmissionBase(
  env: OrgMutationEnv,
  groupId: string,
): EngineRemoteJournalSubmissionInput {
  return {
    groupId,
    ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
    scope: env.journalScope,
    signingPublicKeyBase64: bytesToBase64(env.signer.signingPublicKey),
    signingSecretKeyBase64: bytesToBase64(env.signer.signingPrivateKey),
  };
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
