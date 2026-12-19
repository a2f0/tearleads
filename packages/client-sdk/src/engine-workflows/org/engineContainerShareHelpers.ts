import type {
  EngineOrgReadModelResult,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { runEngineSyncQueryContainerProjections } from "./engineContainerRemoteWorkflow";
import { syncEngineOrgReadModelOnce } from "./engineOrgQueries";
import {
  canonicalGroupNameKey,
  type EngineCollectedPolicySigner,
  type EngineResolvedUserTarget,
  loadEngineOrgMetadataContainer,
  openEngineGroupName,
} from "./enginePolicyResolution";

export async function loadContainerProjection(
  client: EngineClient,
  containerId: string,
  bypassCache = false,
): Promise<Readonly<Record<string, unknown>> | null> {
  const projections = await runEngineSyncQueryContainerProjections(
    client,
    [containerId],
    false,
    bypassCache ? { bypassCache: true } : undefined,
  );
  const entry = projections.find(
    (item) => item.containerId === containerId && item.kind === "projection",
  );
  return entry?.kind === "projection" ? entry.projection : null;
}

export interface ParsedGroupPolicyHead {
  readonly encapsulationPublicKeyBase64: string;
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly stateHash: string;
  readonly version: number;
}

export function parseGroupPolicyHead(
  history: Readonly<Record<string, unknown>>,
): ParsedGroupPolicyHead | null {
  const head = readRecordField(history, "head");
  if (!isPlainRecord(head)) return null;
  const stateHash = readNonEmptyString(readRecordField(head, "stateHash"));
  const keyFingerprint = readNonEmptyString(
    readRecordField(head, "keyFingerprint"),
  );
  const encapsulationPublicKeyBase64 = readNonEmptyString(
    readRecordField(head, "encapsulationPublicKey"),
  );
  const version = readRecordField(head, "version");
  const keyEpoch = readRecordField(head, "keyEpoch");
  const rawMembers = readRecordField(head, "memberUserIds");
  if (
    !stateHash ||
    !keyFingerprint ||
    !encapsulationPublicKeyBase64 ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof keyEpoch !== "number" ||
    !Number.isSafeInteger(keyEpoch) ||
    keyEpoch < 1 ||
    !Array.isArray(rawMembers)
  ) {
    return null;
  }
  return {
    encapsulationPublicKeyBase64,
    keyEpoch,
    keyFingerprint,
    memberUserIds: rawMembers.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    ),
    stateHash,
    version,
  };
}

export async function resolveShareAuthorContext(
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  organizationId: string,
) {
  const callerUserId = runtime.auth.userId;
  const signer = resolveSignerMaterial(
    runtime.crypto,
    runtime.crypto.signingFingerprint,
  );
  const rootSigningKeyFingerprint =
    readNonEmptyString(runtime.crypto.signingFingerprint) ??
    (runtime.crypto.signingKeyPair
      ? await toFingerprint(runtime.crypto.signingKeyPair.signingPublicKey)
      : null);
  if (!callerUserId || !signer || !rootSigningKeyFingerprint) return null;
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(runtime.crypto),
    organizationId,
    signer,
    userId: callerUserId,
  });
  const authorKeyFingerprint = await toFingerprint(
    base64ToBytes(credentials.author.signerPublicKeyBase64),
  );
  const rootSigningPublicKeyBase64 = runtime.crypto.signingKeyPair
    ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
    : null;
  const signerPublicKeys = [
    {
      deviceId: credentials.author.signerDeviceId,
      keyFingerprint: authorKeyFingerprint,
      publicKeyBase64: credentials.author.signerPublicKeyBase64,
      userId: credentials.author.signerUserId,
    },
    ...(rootSigningPublicKeyBase64 &&
    rootSigningKeyFingerprint !== authorKeyFingerprint
      ? [
          {
            deviceId: "root",
            keyFingerprint: rootSigningKeyFingerprint,
            publicKeyBase64: rootSigningPublicKeyBase64,
            userId: callerUserId,
          },
        ]
      : []),
  ];
  const callerDeviceSigner =
    credentials.author.signerDeviceId !== "root"
      ? {
          fingerprint: authorKeyFingerprint,
          publicKeyBase64: credentials.author.signerPublicKeyBase64,
          userId: callerUserId,
        }
      : null;
  return {
    callerDeviceSigner,
    callerUserId,
    credentials,
    rootSigningKeyFingerprint,
    rootSigningPublicKeyBase64,
    signerPublicKeys,
  };
}

export type ShareAuthorContext = NonNullable<
  Awaited<ReturnType<typeof resolveShareAuthorContext>>
>;

export function hasMatchingDirectUserGrant(
  projection: Readonly<Record<string, unknown>>,
  userId: string,
  accessLevel: "admin" | "read" | "write",
): boolean {
  const path = readRecordField(projection, "path");
  const leaf = Array.isArray(path) ? path.at(-1) : null;
  const state = isPlainRecord(leaf) ? readRecordField(leaf, "state") : null;
  const grants = isPlainRecord(state)
    ? readRecordField(state, "directGrants")
    : null;
  return (
    Array.isArray(grants) &&
    grants.some(
      (g) =>
        isPlainRecord(g) &&
        readRecordField(g, "subjectType") === "user" &&
        readRecordField(g, "subjectId") === userId &&
        readRecordField(g, "accessLevel") === accessLevel,
    )
  );
}

export async function resolveUserShareRecipientFingerprint(input: {
  readonly callerUserId: string;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly rootSigningKeyFingerprint: string;
  readonly userId: string;
}): Promise<{
  readonly expectedRecipientFp: string;
  readonly memberGroupId: string | undefined;
  readonly memberGroupStateHash: string | undefined;
  readonly readModelCursor: string | undefined;
} | null> {
  if (input.userId === input.callerUserId) {
    return {
      expectedRecipientFp: input.rootSigningKeyFingerprint,
      memberGroupId: undefined,
      memberGroupStateHash: undefined,
      readModelCursor: undefined,
    };
  }
  const loadModel = async () => {
    try {
      const res = await input.client.dispatch({
        method: "getOrgReadModel",
        organizationId: input.organizationId,
        requesterUserId: input.callerUserId,
      });
      return res.kind === "orgReadModel" ? res.readModel : null;
    } catch {
      return null;
    }
  };
  let readModel = await loadModel();
  if (!readModel) return null;
  let directoryEntry = readModel.directoryUsers.find(
    (u) => u.userId === input.userId,
  );
  if (!directoryEntry) {
    await syncEngineOrgReadModelOnce(
      input.client,
      input.organizationId,
      input.callerUserId,
    ).catch(() => undefined);
    readModel = await loadModel();
    directoryEntry = readModel?.directoryUsers.find(
      (u) => u.userId === input.userId,
    );
  }
  const expectedRecipientFp = readNonEmptyString(
    directoryEntry?.signingKeyFingerprint,
  );
  if (!readModel || !expectedRecipientFp) return null;
  return {
    expectedRecipientFp,
    memberGroupId:
      readNonEmptyString(readModel.state?.memberGroupId) ?? undefined,
    memberGroupStateHash:
      readNonEmptyString(readModel.state?.memberGroupStateHash) ?? undefined,
    readModelCursor:
      readModel.state?.cursor ?? readModel.appliedCursor ?? undefined,
  };
}

export async function verifyEngineRosterRecipient(input: {
  readonly client: EngineClient;
  readonly membersGroupId?: string | null | undefined;
  readonly membersStateHash?: string | null | undefined;
  readonly organizationId: string;
  readonly signers?:
    | ReadonlyArray<EngineRemotePolicyHistorySignerInput>
    | undefined;
  readonly userId: string;
}): Promise<void> {
  const result = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.membersGroupId ? { membersGroupId: input.membersGroupId } : {}),
    ...(input.membersStateHash
      ? { membersStateHash: input.membersStateHash }
      : {}),
    operation: "verifyRosterRecipient",
    organizationId: input.organizationId,
    ...(input.signers && input.signers.length > 0
      ? { signers: input.signers }
      : {}),
    userId: input.userId,
  });
  const status = readNonEmptyString(readRecordField(result, "status"));
  if (status === "verified" || status === "roster_vouched") {
    return;
  }
  if (status === "refused") {
    const message =
      readNonEmptyString(readRecordField(result, "error")) ??
      "Recipient identity verification failed";
    throw new Error(message);
  }
  throw new UnverifiedUserIdentityError(input.userId);
}

export function buildUserShareTargetsAndSigners(
  baseSignerPublicKeys: ShareAuthorContext["signerPublicKeys"],
  targets: ReadonlyArray<EngineResolvedUserTarget>,
) {
  const userTargets = targets.map((t) => ({
    keyFingerprint: t.keyFingerprint,
    publicKeyBase64: t.publicKeyBase64,
    userDeviceStateHash: t.userDeviceStateHash,
    userId: t.userId,
    userKeyEpoch: t.userKeyEpoch,
  }));
  const signerPublicKeys = [
    ...baseSignerPublicKeys,
    ...targets.flatMap((t) => [
      {
        deviceId: "root",
        keyFingerprint: t.signingKeyFingerprint,
        publicKeyBase64: t.signingPublicKeyBase64,
        userId: t.userId,
      },
      ...t.deviceSigners.map((d) => ({
        deviceId: d.deviceId,
        keyFingerprint: d.signingKeyFingerprint,
        publicKeyBase64: d.signingPublicKeyBase64,
        userId: t.userId,
      })),
    ]),
  ];
  return { signerPublicKeys, userTargets };
}

function resolveKnownGroupPlainName(
  targetGroup: EngineOrgReadModelResult["groups"][number] | undefined,
  memberGroupId: string | null,
  isMemberGroupFallback: boolean,
): string | null {
  if (isMemberGroupFallback) return "Members";
  if (targetGroup && targetGroup.name.length > 0) return targetGroup.name;
  if (targetGroup?.isBuiltin && memberGroupId) {
    return targetGroup.groupId === memberGroupId ? "Members" : "Admins";
  }
  return null;
}

export function resolveGroupShareTargetInfo(
  readModel: EngineOrgReadModelResult,
  groupId: string,
  expectedGroupName: string,
): {
  readonly adminsGroup: EngineOrgReadModelResult["groups"][number] | undefined;
  readonly knownPlainName: string | null;
  readonly pinnedStateHash: string;
} | null {
  const memberGroupId = readModel.state?.memberGroupId ?? null;
  const targetGroup = readModel.groups.find((g) => g.groupId === groupId);
  const isMemberGroupFallback =
    !targetGroup && memberGroupId !== null && groupId === memberGroupId;
  if (!targetGroup && !isMemberGroupFallback) return null;
  const pinnedStateHash = targetGroup
    ? targetGroup.stateHash
    : (readModel.state?.memberGroupStateHash ?? null);
  if (!pinnedStateHash) return null;
  const knownPlainName = resolveKnownGroupPlainName(
    targetGroup,
    memberGroupId,
    isMemberGroupFallback,
  );
  if (knownPlainName !== null && knownPlainName !== expectedGroupName) {
    return null;
  }
  const adminsGroup = readModel.groups.find(
    (g) => g.isBuiltin && g.groupId !== memberGroupId,
  );
  return { adminsGroup, knownPlainName, pinnedStateHash };
}

export async function loadGroupSharePolicyHistory(input: {
  readonly adminsGroup: EngineOrgReadModelResult["groups"][number] | undefined;
  readonly client: EngineClient;
  readonly groupId: string;
  readonly organizationId: string;
  readonly pinnedStateHash: string;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<{
  readonly adminsHistory: Readonly<Record<string, unknown>> | undefined;
  readonly history: Readonly<Record<string, unknown>>;
}> {
  const loadTargetHistory = (
    externalAuthority?: Readonly<Record<string, unknown>>,
  ) =>
    runEngineRemoteOrgWorkflow(input.client, {
      ...(externalAuthority ? { externalAuthority } : {}),
      operation: "loadPolicyHistory",
      organizationId: input.organizationId,
      pinnedStateHash: input.pinnedStateHash,
      principalId: input.groupId,
      principalType: "group",
      signers: input.signers,
    });

  if (input.adminsGroup && input.adminsGroup.groupId !== input.groupId) {
    const adminsHistory = await runEngineRemoteOrgWorkflow(input.client, {
      operation: "loadPolicyHistory",
      organizationId: input.organizationId,
      ...(input.adminsGroup.stateHash
        ? { pinnedStateHash: input.adminsGroup.stateHash }
        : {}),
      principalId: input.adminsGroup.groupId,
      principalType: "group",
      signers: input.signers,
    });
    const adminsAuthority = readRecordField(adminsHistory, "externalAuthority");
    return {
      adminsHistory,
      history: await loadTargetHistory(
        isPlainRecord(adminsAuthority) ? adminsAuthority : undefined,
      ),
    };
  }
  return { adminsHistory: undefined, history: await loadTargetHistory() };
}

export function parsePolicyHistoryCurrentBundle(
  history: Readonly<Record<string, unknown>>,
): PrincipalPolicyBundleResponse | null {
  const rawBundle = readRecordField(history, "currentBundle");
  return isPlainRecord(rawBundle)
    ? PrincipalPolicyBundleResponseSchema.parse({
        ...rawBundle,
        previousStates: [],
      })
    : null;
}

export async function verifyCustomGroupShareName(input: {
  readonly callerKeys: ShareAuthorContext["credentials"]["callerKeys"];
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly organizationId: string;
  readonly parsedBundle: PrincipalPolicyBundleResponse | null;
}): Promise<boolean> {
  if (!input.parsedBundle) return false;
  const signedName = await openEngineGroupName({
    bundle: input.parsedBundle,
    callerKeys: input.callerKeys,
    client: input.client,
    container: await loadEngineOrgMetadataContainer(
      input.client,
      input.organizationId,
    ),
    organizationId: input.organizationId,
  });
  return (
    canonicalGroupNameKey(signedName) ===
    canonicalGroupNameKey(input.expectedGroupName)
  );
}

export function buildGroupShareSigners(
  baseSignerPublicKeys: ShareAuthorContext["signerPublicKeys"],
  signers: ReadonlyArray<EngineCollectedPolicySigner>,
) {
  return [
    ...baseSignerPublicKeys,
    ...signers.flatMap((s) =>
      s.signingKeyFingerprint && s.signingPublicKeyBase64
        ? [
            {
              deviceId: s.deviceId ?? "root",
              keyFingerprint: s.signingKeyFingerprint,
              publicKeyBase64: s.signingPublicKeyBase64,
              userId: s.userId,
            },
          ]
        : [],
    ),
  ];
}
