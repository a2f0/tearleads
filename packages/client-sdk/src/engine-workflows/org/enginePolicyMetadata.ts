import type { EngineOpenGroupNameInput } from "@tearleads/core/engine-wasm";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import { isPlainRecord, readRecordField } from "../engineRemoteWorkflow";
import { runEngineSyncQueryContainerProjections } from "./engineContainerRemoteWorkflow";

export type EngineGroupHead = ReferencedPrincipalHead & {
  readonly principalType: "group";
};

export interface EngineOrgAuthorityDescriptor {
  readonly adminGroupId: string;
  readonly groupHeads: ReadonlyArray<EngineGroupHead>;
  readonly memberGroupId: string;
  readonly organizationId: string;
  readonly version: 2;
}

/** The container whose key seals the names of an organization's groups. */
export interface EngineOrgMetadataContainer {
  readonly containerId: string;
  readonly projection: Readonly<Record<string, unknown>>;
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

export function parseEngineGroupHead(entry: unknown): EngineGroupHead {
  if (!isPlainRecord(entry)) {
    throw new Error("Group policy head is invalid");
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
    throw new Error("Group policy head is invalid");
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
    groupHeads: rawGroupHeads.map(parseEngineGroupHead),
    memberGroupId,
    organizationId,
    version: 2,
  };
}

export async function loadEngineOrgMetadataContainer(
  client: EngineClient,
  organizationId: string,
): Promise<EngineOrgMetadataContainer> {
  const slot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId,
  });
  const containersRes = await client.dispatch({
    method: "listContainers",
    organizationId,
  });
  const metaContainer =
    containersRes.kind === "containers"
      ? containersRes.containers.find(
          (c) => c.organizationId === organizationId && c.systemSlot === slot,
        )
      : undefined;
  if (!metaContainer) {
    throw new Error("Organization metadata container has not been discovered");
  }
  const projections = await runEngineSyncQueryContainerProjections(
    client,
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
  return { containerId: metaContainer.id, projection: entry.projection };
}

/**
 * Reads the name in a group policy that the engine has verified. A built-in
 * group's name needs no `container`.
 */
export async function openEngineGroupName(input: {
  readonly bundle: Pick<PrincipalPolicyBundleResponse, "currentState">;
  readonly callerKeys: EngineOpenGroupNameInput["callerKeys"];
  readonly client: EngineClient;
  readonly container: EngineOrgMetadataContainer | null;
  readonly organizationId: string;
}): Promise<string> {
  const { bundle, callerKeys, client, container, organizationId } = input;
  const opened = await client.dispatch({
    method: "openGroupName",
    params: {
      groupId: bundle.currentState.principalId,
      organizationId,
      stateHash: bundle.currentState.stateHash,
      ...(callerKeys ? { callerKeys } : {}),
      ...(container ? { projection: container.projection } : {}),
    },
  });
  if (opened.kind !== "groupNameOpened") {
    throw new Error("Group name could not be read");
  }
  return opened.name;
}
