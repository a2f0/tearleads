import type { EngineOpenGroupNameInput } from "@tearleads/core/engine-wasm";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import { isPlainRecord, readRecordField } from "../engineRemoteWorkflow";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflowError";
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

/** Whether the head in a projection makes the folder a root with the role. */
function isRootWithSystemSlot(
  projection: EngineOrgMetadataContainer["projection"],
  organizationId: string,
  slot: string,
): boolean {
  const path = readRecordField(projection, "path");
  if (!Array.isArray(path) || path.length !== 1) return false;
  const head: unknown = path[0];
  const state = isPlainRecord(head) ? readRecordField(head, "state") : null;
  return (
    isPlainRecord(state) &&
    readRecordField(state, "organizationId") === organizationId &&
    readRecordField(state, "systemSlot") === slot
  );
}

/** Reads one folder's projection, or why the server or the engine refused it. */
async function readCandidate(
  client: EngineClient,
  containerId: string,
): Promise<EngineOrgMetadataContainer["projection"] | Error | null> {
  try {
    const projections = await runEngineSyncQueryContainerProjections(
      client,
      [containerId],
      false,
    );
    const entry = projections.find((item) => item.containerId === containerId);
    return entry?.kind === "projection" ? entry.projection : null;
  } catch (error) {
    if (error instanceof EngineRemoteWorkflowError) return error;
    throw error;
  }
}

/**
 * Loads the folder that keeps an organization's group names. On a new device its
 * role may still be the listing's claim. A claim only picks a folder to read, and
 * a server can claim the role for several. The choice here proves nothing: the
 * engine verifies the folder before it seals a name for it, and a name opens
 * only with the key it was sealed with.
 */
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
  const containers =
    containersRes.kind === "containers"
      ? containersRes.containers.filter(
          (c) => c.organizationId === organizationId,
        )
      : [];
  // An older version stored roles without checking them, so a stored role is
  // asked first but proves no more than a claim.
  const candidates = [
    ...containers.filter((c) => c.systemSlot === slot),
    ...containers.filter(
      (c) => c.systemSlot !== slot && c.claimedSystemSlot === slot,
    ),
  ];
  let isUnavailable = false;
  let refusal: Error | null = null;
  for (const candidate of candidates) {
    const projection = await readCandidate(client, candidate.id);
    if (projection instanceof Error) {
      refusal ??= projection;
    } else if (projection === null) {
      isUnavailable = true;
    } else if (isRootWithSystemSlot(projection, organizationId, slot)) {
      return { projection };
    }
  }
  if (refusal) throw refusal;
  throw new Error(
    isUnavailable
      ? "Group metadata container is unavailable"
      : "Organization metadata container has not been discovered",
  );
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
