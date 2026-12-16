import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemoteGroupCommitRematInput,
  EngineRemoteJournalSubmissionInput,
} from "@tearleads/core/engine-wasm";
import { parseArtifactSigner, toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  buildSyncCredentialsPayload,
  type ExplicitSyncInstallCredentialsPayload,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { hydrateEngineCustomGroupNames } from "./engineGroupNameHydration";
import type { EnginePolicySigner } from "./engineOrgPolicyBuilders";
import { syncEngineOrgReadModelOnce } from "./engineOrgQueries";
import { projectEngineDirectoryAndGroups } from "./engineOrgReadModelAdapter";
import {
  type EngineResolvedUserTarget,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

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

function resolveMutationDeviceSigner(
  artifactSigner: ReturnType<
    Tearleads["runtime"]["input"]
  >["crypto"]["artifactSigner"],
): {
  readonly deviceId: string;
  readonly journalDeviceSigner: {
    readonly deviceId: string;
    readonly fingerprint: string;
  } | null;
} {
  const parsed = artifactSigner
    ? parseArtifactSigner(artifactSigner.deviceName)
    : null;
  if (artifactSigner && parsed?.kind === "device") {
    return {
      deviceId: artifactSigner.deviceName,
      journalDeviceSigner: {
        deviceId: parsed.deviceId,
        fingerprint: artifactSigner.fingerprint,
      },
    };
  }
  return { deviceId: "root", journalDeviceSigner: null };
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
  const { deviceId, journalDeviceSigner } = resolveMutationDeviceSigner(
    runtime.crypto.artifactSigner,
  );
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
    journalScope: {
      ...(journalDeviceSigner ? { deviceSigner: journalDeviceSigner } : {}),
      identityTrustDomain,
      organizationId,
      signingFingerprint: signerFingerprint,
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
      deviceId,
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
