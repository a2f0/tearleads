import type {
  EngineOrgReadModelResult,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import { hasForbiddenGroupNameCharacter } from "../../data/principals/principalPolicyRequest";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { runEngineSyncQueryContainerProjections } from "./engineContainerRemoteWorkflow";
import {
  callerDeviceSignerOf,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";
import type { EngineGroupRole } from "./enginePolicyHistoryHelpers";
import {
  canonicalGroupNameKey,
  type EngineCollectedPolicySigner,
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

export async function resolveShareAuthorContext(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}) {
  const { apiBaseUrl, client, organizationId, runtime } = input;
  const callerUserId = runtime.auth.userId;
  const rootSigningKeyFingerprint =
    readNonEmptyString(runtime.crypto.signingFingerprint) ??
    (runtime.crypto.signingKeyPair
      ? await toFingerprint(runtime.crypto.signingKeyPair.signingPublicKey)
      : null);
  if (!callerUserId || !rootSigningKeyFingerprint) return null;
  const signer = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto: runtime.crypto,
    rootFingerprint: rootSigningKeyFingerprint,
    userId: callerUserId,
  });
  if (!signer) return null;
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(runtime.crypto),
    organizationId,
    signer: signer.credentials,
    userId: callerUserId,
  });
  const rootSigningPublicKeyBase64 = runtime.crypto.signingKeyPair
    ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
    : null;
  const signerPublicKeys = [
    {
      deviceId: signer.credentials.deviceId,
      keyFingerprint: signer.fingerprint,
      publicKeyBase64: signer.publicKeyBase64,
      userId: callerUserId,
    },
    ...(rootSigningPublicKeyBase64 &&
    rootSigningKeyFingerprint !== signer.fingerprint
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
    callerDeviceSigner: callerDeviceSignerOf(signer, callerUserId),
    callerUserId,
    credentials,
    rootSigningKeyFingerprint,
    rootSigningPublicKeyBase64,
    signer,
    signerPublicKeys,
  };
}

export type ShareAuthorContext = NonNullable<
  Awaited<ReturnType<typeof resolveShareAuthorContext>>
>;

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
  throwUnlessVouchedFor(result, input.userId);
  const status = readRecordField(result, "status");
  if (status !== "verified" && status !== "roster_vouched") {
    throw new UnverifiedUserIdentityError(input.userId);
  }
}

/** Throws if the engine's `answer` is that it knows nobody who vouches for the user. */
export function throwUnlessVouchedFor(
  answer: Readonly<Record<string, unknown>>,
  userId: string,
): void {
  const status = readRecordField(answer, "status");
  if (status === "refused") {
    throw new Error(
      readNonEmptyString(readRecordField(answer, "error")) ??
        "Recipient identity verification failed",
    );
  }
  if (status === "unvouched") throw new UnverifiedUserIdentityError(userId);
}

/** The state of a group that the read model lists, or `null`. */
export function listedGroupStateHash(
  readModel: EngineOrgReadModelResult,
  groupId: string,
): string | null {
  const group = readModel.groups.find((g) => g.groupId === groupId);
  if (group) return group.stateHash || null;
  return groupId === readModel.state?.memberGroupId
    ? (readModel.state.memberGroupStateHash ?? null)
    : null;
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

type GroupShareNameCheck =
  | { readonly status: "matched" }
  | { readonly status: "unverified" }
  | {
      readonly reason: "forbidden_characters" | "name_mismatch";
      readonly status: "mismatch";
    };

/**
 * Checks whether the group verified by `loadPolicyHistory` is the one that the
 * user chose by its name. The server lists the groups, so only the
 * organization's policy says which are Admins and Members, and only the signed
 * name counts for any other.
 */
export async function checkGroupShareName(input: {
  readonly callerKeys: ShareAuthorContext["credentials"]["callerKeys"];
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly organizationId: string;
  readonly role: EngineGroupRole | null;
  readonly parsedBundle: PrincipalPolicyBundleResponse | null;
}): Promise<GroupShareNameCheck> {
  if (input.role === "admins" || input.role === "members") {
    const builtinName = input.role === "admins" ? "Admins" : "Members";
    if (input.expectedGroupName === builtinName) return { status: "matched" };
    return {
      reason: hasForbiddenGroupNameCharacter(input.expectedGroupName)
        ? "forbidden_characters"
        : "name_mismatch",
      status: "mismatch",
    };
  }
  if (!input.role || !input.parsedBundle) return { status: "unverified" };
  if (hasForbiddenGroupNameCharacter(input.expectedGroupName)) {
    return { reason: "forbidden_characters", status: "mismatch" };
  }
  const expectedKey = canonicalGroupNameKey(input.expectedGroupName);
  if (expectedKey === "admins" || expectedKey === "members") {
    return { reason: "name_mismatch", status: "mismatch" };
  }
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
  if (hasForbiddenGroupNameCharacter(signedName)) {
    return { reason: "forbidden_characters", status: "mismatch" };
  }
  return canonicalGroupNameKey(signedName) === expectedKey
    ? { status: "matched" }
    : { reason: "name_mismatch", status: "mismatch" };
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
