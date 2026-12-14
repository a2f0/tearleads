import type { EngineClient } from "@tearleads/client-sdk";
import {
  decryptGroupMetadata,
  deriveOrganizationMetadataContainerSystemSlot,
  type GroupMetadataKey,
  type ReferencedPrincipalHead,
  readGroupMetadata,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { runEngineSyncQueryContainerProjections } from "./engineContainerRemoteWorkflow";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "./engineRemoteWorkflow";

export interface EngineOrgAuthorityDescriptor {
  readonly adminGroupId: string;
  readonly groupHeads: ReadonlyArray<
    ReferencedPrincipalHead & { readonly principalType: "group" }
  >;
  readonly memberGroupId: string;
  readonly organizationId: string;
  readonly version: 2;
}

export interface EngineOrgMetadataKeyring {
  readonly current: GroupMetadataKey;
  readonly keys: ReadonlyMap<string, Uint8Array>;
}

export function hasForbiddenGroupNameCharacter(name: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(name);
}

export function canonicalGroupNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("en-US")
    .normalize("NFKC");
}

function parseDescriptorGroupHead(
  entry: unknown,
): ReferencedPrincipalHead & { readonly principalType: "group" } {
  if (!isPlainRecord(entry)) {
    throw new Error("Organization authority descriptor groupHead is invalid");
  }
  const principalType = readRecordField(entry, "principalType");
  const principalId = readRecordField(entry, "principalId");
  const headVersion = readRecordField(entry, "version");
  const keyEpoch = readRecordField(entry, "keyEpoch");
  const stateHash = readRecordField(entry, "stateHash");
  const keyFingerprint = readRecordField(entry, "keyFingerprint");
  if (
    principalType !== "group" ||
    typeof principalId !== "string" ||
    typeof headVersion !== "number" ||
    typeof keyEpoch !== "number" ||
    typeof stateHash !== "string" ||
    typeof keyFingerprint !== "string"
  ) {
    throw new Error("Organization authority descriptor groupHead is invalid");
  }
  return {
    keyEpoch,
    keyFingerprint,
    principalId,
    principalType: "group",
    stateHash,
    version: headVersion,
  };
}

export function parseEngineOrgAuthorityDescriptor(
  ciphertext: string,
): EngineOrgAuthorityDescriptor {
  const parsed: unknown = JSON.parse(
    new TextDecoder().decode(base64ToBytes(ciphertext)),
  );
  if (!isPlainRecord(parsed)) {
    throw new Error("Organization authority descriptor is invalid");
  }
  const version = readRecordField(parsed, "version");
  const organizationId = readRecordField(parsed, "organizationId");
  const adminGroupId = readRecordField(parsed, "adminGroupId");
  const memberGroupId = readRecordField(parsed, "memberGroupId");
  const rawGroupHeads = readRecordField(parsed, "groupHeads");
  if (
    version !== 2 ||
    typeof organizationId !== "string" ||
    typeof adminGroupId !== "string" ||
    typeof memberGroupId !== "string" ||
    !Array.isArray(rawGroupHeads)
  ) {
    throw new Error("Organization authority descriptor is invalid");
  }
  return {
    adminGroupId,
    groupHeads: rawGroupHeads.map(parseDescriptorGroupHead),
    memberGroupId,
    organizationId,
    version: 2,
  };
}

export function encodeEngineOrgAuthorityDescriptor(
  descriptor: EngineOrgAuthorityDescriptor,
): string {
  const sortedHeads = [...descriptor.groupHeads].sort((a, b) =>
    a.principalId < b.principalId ? -1 : a.principalId > b.principalId ? 1 : 0,
  );
  return bytesToBase64(
    new TextEncoder().encode(
      JSON.stringify({
        adminGroupId: descriptor.adminGroupId,
        groupHeads: sortedHeads,
        memberGroupId: descriptor.memberGroupId,
        organizationId: descriptor.organizationId,
        version: 2,
      }),
    ),
  );
}

export async function loadEngineOrgMetadataKeyring(input: {
  readonly callerKeys?:
    | {
        readonly groupSecretKeysByEpochId?: Readonly<Record<string, string>>;
        readonly userSecretKeysByFingerprint?: Readonly<Record<string, string>>;
      }
    | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
}): Promise<EngineOrgMetadataKeyring> {
  const slot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: input.organizationId,
  });
  const containersRes = await input.client.dispatch({
    method: "listContainers",
    organizationId: input.organizationId,
  });
  if (containersRes.kind !== "containers") {
    throw new Error("Organization metadata container has not been discovered");
  }
  const metaContainer = containersRes.containers.find(
    (c) => c.organizationId === input.organizationId && c.systemSlot === slot,
  );
  if (!metaContainer) {
    throw new Error("Organization metadata container has not been discovered");
  }
  const projections = await runEngineSyncQueryContainerProjections(
    input.client,
    [metaContainer.id],
    false,
  );
  const entry = projections.find(
    (item) =>
      item.containerId === metaContainer.id && item.kind === "projection",
  );
  if (entry?.kind !== "projection") {
    throw new Error("Group metadata container is unavailable");
  }
  const unwrapped = await input.client.dispatch({
    method: "unwrapContainerKeks",
    params: {
      ...(input.callerKeys ? { callerKeys: input.callerKeys } : {}),
      projection: entry.projection,
    },
  });
  if (unwrapped.kind !== "containerKeksUnwrapped") {
    throw new Error("Group metadata container key is unavailable");
  }
  const rawKeks = readRecordField(entry.projection, "containerKeks");
  const leafKek = Array.isArray(rawKeks) ? rawKeks.at(-1) : null;
  const currentEpochId = isPlainRecord(leafKek)
    ? readNonEmptyString(readRecordField(leafKek, "containerKeyEpochId"))
    : null;
  const keys = new Map<string, Uint8Array>();
  for (const [epochId, b64] of Object.entries(unwrapped.keysByEpochId)) {
    keys.set(epochId, base64ToBytes(b64));
  }
  const currentKeyMaterial = currentEpochId ? keys.get(currentEpochId) : null;
  if (!currentEpochId || !currentKeyMaterial) {
    throw new Error("Group metadata container key is unavailable");
  }
  return {
    current: {
      containerId: metaContainer.id,
      containerKeyEpochId: currentEpochId,
      keyMaterial: currentKeyMaterial,
      organizationId: input.organizationId,
    },
    keys,
  };
}

export async function decryptEngineSignedGroupName(
  bundle: Pick<
    PrincipalPolicyBundleResponse,
    "currentPayload" | "currentState"
  >,
  organizationId: string,
  keyring: EngineOrgMetadataKeyring | null,
): Promise<string> {
  const metadata = readGroupMetadata(bundle.currentPayload.ciphertext);
  if ("role" in metadata) {
    return metadata.role === "admins" ? "Admins" : "Members";
  }
  if (
    metadata.organizationId !== organizationId ||
    metadata.groupId !== bundle.currentState.principalId ||
    bundle.currentState.principalType !== "group"
  ) {
    throw new Error("Group metadata scope does not match its signed group");
  }
  const keyMaterial = keyring?.keys.get(metadata.containerKeyEpochId);
  if (!keyMaterial) {
    throw new Error("Group metadata historical key is unavailable");
  }
  return decryptGroupMetadata({
    groupId: bundle.currentState.principalId,
    key: { ...metadata, keyMaterial },
    payload: bundle.currentPayload.ciphertext,
  });
}
