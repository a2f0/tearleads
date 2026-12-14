import type {
  ContainerContentsStoreRuntime,
  EngineClient,
} from "@tearleads/client-sdk";
import type {
  EngineOrgDirectoryUserSummary,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  runEngineRemoteContainerMutation,
  runEngineSyncQueryContainerProjections,
} from "./engineContainerRemoteWorkflow";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "./engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "./engineRemoteWorkflow";

async function loadContainerProjection(
  client: EngineClient,
  containerId: string,
): Promise<Readonly<Record<string, unknown>> | null> {
  const projections = await runEngineSyncQueryContainerProjections(
    client,
    [containerId],
    false,
  );
  const entry = projections.find(
    (item) => item.containerId === containerId && item.kind === "projection",
  );
  return entry?.kind === "projection" ? entry.projection : null;
}

async function resolveUserEncryptionTarget(
  client: EngineClient,
  userId: string,
  expectedSigningKeyFingerprint: string,
): Promise<{
  readonly keyFingerprint: string;
  readonly publicKeyBase64: string;
  readonly userDeviceStateHash: string;
  readonly userId: string;
  readonly userKeyEpoch: number;
} | null> {
  if (!expectedSigningKeyFingerprint) return null;
  // Rust's `importVerifiedUser` verifies `expectedSigningKeyFingerprint`
  // against both the fetched identity and existing `trusted_user_identity_pins`
  // rows (recording a security incident on conflict). Always require a pinned
  // expected fingerprint rather than trusting an unpinned directory fetch.
  const imported = await runEngineRemoteOrgWorkflow(client, {
    expectedSigningKeyFingerprint,
    operation: "importVerifiedUser",
    provenance: "observed",
    userId,
  });
  const verifiedSigningFp = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  if (verifiedSigningFp !== expectedSigningKeyFingerprint) {
    return null;
  }
  const signingPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "signingPublicKey"),
  );
  const publicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "encapsulationPublicKey"),
  );
  const keyFingerprint = readNonEmptyString(
    readRecordField(imported, "encapsulationKeyFingerprint"),
  );
  if (!signingPublicKeyBase64 || !publicKeyBase64 || !keyFingerprint) {
    return null;
  }
  const deviceState = await runEngineRemoteAuthWorkflow(client, {
    operation: "deviceStateRead",
    rootRecoveryPublicKeyBase64: publicKeyBase64,
    rootSigningPublicKeyBase64: signingPublicKeyBase64,
    userId,
  });
  if (readRecordField(deviceState, "present") !== true) return null;
  const userDeviceStateHash = readNonEmptyString(
    readRecordField(deviceState, "headStateHash"),
  );
  const rawHeadKeyEpoch = readRecordField(deviceState, "headKeyEpoch");
  const userKeyEpoch =
    typeof rawHeadKeyEpoch === "number" &&
    Number.isSafeInteger(rawHeadKeyEpoch) &&
    rawHeadKeyEpoch >= 1
      ? rawHeadKeyEpoch
      : null;
  const activePublicKeyBase64 = readNonEmptyString(
    readRecordField(deviceState, "headUserEncryptionPublicKey"),
  );
  const activeKeyFingerprint = readNonEmptyString(
    readRecordField(deviceState, "headUserEncryptionKeyFingerprint"),
  );
  if (
    !userDeviceStateHash ||
    userKeyEpoch === null ||
    !activePublicKeyBase64 ||
    !activeKeyFingerprint
  ) {
    return null;
  }
  return {
    keyFingerprint: activeKeyFingerprint,
    publicKeyBase64: activePublicKeyBase64,
    userDeviceStateHash,
    userId,
    userKeyEpoch,
  };
}

async function collectVerifiedPolicySigners(input: {
  readonly callerRootSigner: {
    readonly signingKeyFingerprint: string;
    readonly signingPublicKeyBase64: string | null;
    readonly userId: string;
  };
  readonly client: EngineClient;
  readonly directoryUsers: ReadonlyArray<EngineOrgDirectoryUserSummary>;
}): Promise<ReadonlyArray<EngineRemotePolicyHistorySignerInput>> {
  const byUserId = new Map<string, EngineRemotePolicyHistorySignerInput>();
  const { callerRootSigner } = input;
  if (callerRootSigner.signingPublicKeyBase64) {
    byUserId.set(callerRootSigner.userId, {
      signingKeyFingerprint: callerRootSigner.signingKeyFingerprint,
      signingPublicKeyBase64: callerRootSigner.signingPublicKeyBase64,
      userId: callerRootSigner.userId,
    });
  }
  const candidates: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }> = [
    ...(callerRootSigner.signingPublicKeyBase64
      ? []
      : [
          {
            signingKeyFingerprint: callerRootSigner.signingKeyFingerprint,
            userId: callerRootSigner.userId,
          },
        ]),
    ...input.directoryUsers,
  ];
  for (const user of candidates) {
    if (byUserId.has(user.userId)) continue;
    const expectedFingerprint = readNonEmptyString(user.signingKeyFingerprint);
    if (!expectedFingerprint) continue;
    const imported = await runEngineRemoteOrgWorkflow(input.client, {
      expectedSigningKeyFingerprint: expectedFingerprint,
      operation: "importVerifiedUser",
      provenance: "observed",
      userId: user.userId,
    }).catch(() => null);
    if (!imported) continue;
    const signingPublicKeyBase64 = readNonEmptyString(
      readRecordField(imported, "signingPublicKey"),
    );
    const verifiedFingerprint = readNonEmptyString(
      readRecordField(imported, "signingKeyFingerprint"),
    );
    if (signingPublicKeyBase64 && verifiedFingerprint === expectedFingerprint) {
      byUserId.set(user.userId, {
        signingKeyFingerprint: verifiedFingerprint,
        signingPublicKeyBase64,
        userId: user.userId,
      });
    }
  }
  return Array.from(byUserId.values());
}

interface ParsedGroupPolicyHead {
  readonly encapsulationPublicKeyBase64: string;
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly stateHash: string;
  readonly version: number;
}

function parseGroupPolicyHead(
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

async function resolveShareAuthorContext(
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
  if ("useEnrolledDeviceSigner" in credentials.author) return null;
  const author = credentials.author;
  const authorKeyFingerprint = await toFingerprint(
    base64ToBytes(author.signerPublicKeyBase64),
  );
  const rootSigningPublicKeyBase64 = runtime.crypto.signingKeyPair
    ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
    : null;
  const signerPublicKeys = [
    {
      deviceId: author.signerDeviceId,
      keyFingerprint: authorKeyFingerprint,
      publicKeyBase64: author.signerPublicKeyBase64,
      userId: author.signerUserId,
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
  return {
    author,
    callerUserId,
    credentials,
    rootSigningKeyFingerprint,
    rootSigningPublicKeyBase64,
    signerPublicKeys,
  };
}

export async function runEngineShareContainerWithUser(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly client: EngineClient;
  readonly containerId: string;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
  readonly userId: string;
}): Promise<boolean> {
  const { accessLevel, client, containerId, organizationId, runtime, userId } =
    input;
  const ctx = await resolveShareAuthorContext(runtime, organizationId);
  if (!ctx) return false;
  const projection = await loadContainerProjection(client, containerId);
  if (!projection) return false;

  let expectedRecipientFp: string | null = null;
  if (userId === ctx.callerUserId) {
    expectedRecipientFp = ctx.rootSigningKeyFingerprint;
  } else {
    let orgModelRes: Awaited<ReturnType<EngineClient["dispatch"]>>;
    try {
      orgModelRes = await client.dispatch({
        method: "getOrgReadModel",
        organizationId,
        requesterUserId: ctx.callerUserId,
      });
    } catch {
      return false;
    }
    if (orgModelRes.kind !== "orgReadModel") return false;
    expectedRecipientFp = readNonEmptyString(
      orgModelRes.readModel.directoryUsers.find((u) => u.userId === userId)
        ?.signingKeyFingerprint,
    );
  }
  if (!expectedRecipientFp) return false;

  const recipientTarget = await resolveUserEncryptionTarget(
    client,
    userId,
    expectedRecipientFp,
  );
  if (!recipientTarget) return false;
  const callerTarget =
    ctx.callerUserId === userId
      ? recipientTarget
      : await resolveUserEncryptionTarget(
          client,
          ctx.callerUserId,
          ctx.rootSigningKeyFingerprint,
        );
  if (!callerTarget) return false;
  const userTargets =
    callerTarget.userId !== recipientTarget.userId
      ? [callerTarget, recipientTarget]
      : [recipientTarget];

  await runEngineRemoteContainerMutation(client, {
    author: ctx.author,
    ...(ctx.credentials.callerKeys
      ? { callerKeys: ctx.credentials.callerKeys }
      : {}),
    containerId,
    operation: "share",
    projection,
    recipient: { accessLevel, kind: "user", userId },
    signerPublicKeys: ctx.signerPublicKeys,
    userTargets,
  });
  return true;
}

export async function runEngineShareContainerWithGroup(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly client: EngineClient;
  readonly containerId: string;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}): Promise<boolean> {
  const {
    accessLevel,
    client,
    containerId,
    expectedGroupName,
    groupId,
    organizationId,
    runtime,
  } = input;
  const ctx = await resolveShareAuthorContext(runtime, organizationId);
  if (!ctx) return false;

  const orgModelRes = await client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: ctx.callerUserId,
  });
  if (orgModelRes.kind !== "orgReadModel") return false;
  const targetGroup = orgModelRes.readModel.groups.find(
    (g) => g.groupId === groupId,
  );
  if (
    !targetGroup ||
    targetGroup.name !== expectedGroupName ||
    !targetGroup.stateHash
  ) {
    return false;
  }

  const signers = await collectVerifiedPolicySigners({
    callerRootSigner: {
      signingKeyFingerprint: ctx.rootSigningKeyFingerprint,
      signingPublicKeyBase64: ctx.rootSigningPublicKeyBase64,
      userId: ctx.callerUserId,
    },
    client,
    directoryUsers: orgModelRes.readModel.directoryUsers,
  });
  const history = await runEngineRemoteOrgWorkflow(client, {
    operation: "loadPolicyHistory",
    organizationId,
    ...(targetGroup.stateHash
      ? { pinnedStateHash: targetGroup.stateHash }
      : {}),
    principalId: groupId,
    principalType: "group",
    signers,
  });
  const parsedHead = parseGroupPolicyHead(history);
  if (!parsedHead) return false;

  const projection = await loadContainerProjection(client, containerId);
  if (!projection) return false;

  await runEngineRemoteContainerMutation(client, {
    author: ctx.author,
    ...(ctx.credentials.callerKeys
      ? { callerKeys: ctx.credentials.callerKeys }
      : {}),
    containerId,
    groupPolicies: [{ ...parsedHead, principalId: groupId }],
    operation: "share",
    projection,
    ...(orgModelRes.readModel.appliedCursor
      ? { readModelCursor: orgModelRes.readModel.appliedCursor }
      : {}),
    recipient: { accessLevel, kind: "group", principalId: groupId },
    signerPublicKeys: ctx.signerPublicKeys,
  });
  return true;
}
