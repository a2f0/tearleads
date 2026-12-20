import type { EngineRemotePolicyHistorySignerInput } from "@tearleads/core/engine-wasm";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

export interface EngineVerifiedGroupHistoricalHead {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly stateHash: string;
  readonly version: number;
}

const historicalHeadsByBundle = new WeakMap<
  PrincipalPolicyBundleResponse,
  ReadonlyArray<EngineVerifiedGroupHistoricalHead>
>();

export function getEngineBundleHistoricalHeads(
  bundle: PrincipalPolicyBundleResponse,
): ReadonlyArray<EngineVerifiedGroupHistoricalHead> {
  return historicalHeadsByBundle.get(bundle) ?? [];
}

function extractProjectionUserIds(
  projection: ReadonlyArray<unknown>,
): string[] {
  const memberUserIds: string[] = [];
  for (const member of projection) {
    const uid = isPlainRecord(member)
      ? readNonEmptyString(readRecordField(member, "userId"))
      : null;
    if (uid) memberUserIds.push(uid);
  }
  return memberUserIds;
}

function parseHistoricalHeadEntry(
  entry: unknown,
): EngineVerifiedGroupHistoricalHead | null {
  if (!isPlainRecord(entry)) return null;
  const head = readRecordField(entry, "head");
  const projection = readRecordField(entry, "projection");
  if (!isPlainRecord(head) || !Array.isArray(projection)) return null;
  const version = readRecordField(head, "version");
  const keyEpoch = readRecordField(head, "keyEpoch");
  const stateHash = readNonEmptyString(readRecordField(head, "stateHash"));
  const keyFingerprint = readNonEmptyString(
    readRecordField(head, "keyFingerprint"),
  );
  if (
    typeof version !== "number" ||
    typeof keyEpoch !== "number" ||
    !stateHash ||
    !keyFingerprint
  ) {
    return null;
  }
  return {
    keyEpoch,
    keyFingerprint,
    memberUserIds: extractProjectionUserIds(projection),
    stateHash,
    version,
  };
}

export function extractEngineExternalAuthorityHistoricalHeads(
  rawAuthority: unknown,
): ReadonlyArray<EngineVerifiedGroupHistoricalHead> {
  if (!isPlainRecord(rawAuthority)) return [];
  const rawStates = readRecordField(rawAuthority, "states");
  if (!Array.isArray(rawStates)) return [];
  const seen = new Set<string>();
  const out: EngineVerifiedGroupHistoricalHead[] = [];
  for (const entry of rawStates) {
    const parsed = parseHistoricalHeadEntry(entry);
    if (!parsed || seen.has(parsed.stateHash)) continue;
    seen.add(parsed.stateHash);
    out.push(parsed);
  }
  return out;
}

/** What the organization's signed policy says a group is. */
export type EngineGroupRole = "admins" | "custom" | "members";

/** Reads the role from a `loadPolicyHistory` result about a group. */
export function readEngineGroupRole(
  history: Readonly<Record<string, unknown>>,
): EngineGroupRole | null {
  const role = readRecordField(history, "groupRole");
  return role === "admins" || role === "custom" || role === "members"
    ? role
    : null;
}

export async function loadEnginePrincipalPolicyHistory(input: {
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<{ readonly bundle: PrincipalPolicyBundleResponse }> {
  const history = await runEngineRemoteOrgWorkflow(input.client, {
    operation: "loadPolicyHistory",
    organizationId: input.organizationId,
    ...(input.pinnedStateHash
      ? { pinnedStateHash: input.pinnedStateHash }
      : {}),
    principalId: input.principalId,
    principalType: input.principalType,
    signers: input.signers,
  });
  const rawBundle = readRecordField(history, "currentBundle");
  if (!isPlainRecord(rawBundle)) {
    throw new Error(
      `Policy history for ${input.principalType}:${input.principalId} omitted currentBundle`,
    );
  }
  const bundle = PrincipalPolicyBundleResponseSchema.parse({
    ...rawBundle,
    previousStates: [],
  });
  const historicalHeads = extractEngineExternalAuthorityHistoricalHeads(
    readRecordField(history, "externalAuthority"),
  );
  if (historicalHeads.length > 0) {
    historicalHeadsByBundle.set(bundle, historicalHeads);
  }
  return { bundle };
}

export async function loadEnginePrincipalPolicyBundle(
  input: Parameters<typeof loadEnginePrincipalPolicyHistory>[0],
): Promise<PrincipalPolicyBundleResponse> {
  return (await loadEnginePrincipalPolicyHistory(input)).bundle;
}
