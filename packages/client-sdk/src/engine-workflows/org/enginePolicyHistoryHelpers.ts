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

export async function loadEnginePrincipalPolicyHistory(input: {
  readonly client: EngineClient;
  readonly externalAuthority?: Readonly<Record<string, unknown>> | undefined;
  readonly organizationId: string;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<{
  readonly bundle: PrincipalPolicyBundleResponse;
  readonly externalAuthority: Readonly<Record<string, unknown>> | undefined;
}> {
  const history = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.externalAuthority
      ? { externalAuthority: input.externalAuthority }
      : {}),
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
  const rawAuthority = readRecordField(history, "externalAuthority");
  const bundle = PrincipalPolicyBundleResponseSchema.parse({
    ...rawBundle,
    previousStates: [],
  });
  const historicalHeads =
    extractEngineExternalAuthorityHistoricalHeads(rawAuthority);
  if (historicalHeads.length > 0) {
    historicalHeadsByBundle.set(bundle, historicalHeads);
  }
  return {
    bundle,
    externalAuthority: isPlainRecord(rawAuthority) ? rawAuthority : undefined,
  };
}

export async function loadEnginePrincipalPolicyBundle(input: {
  readonly client: EngineClient;
  readonly externalAuthority?: Readonly<Record<string, unknown>> | undefined;
  readonly organizationId: string;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<PrincipalPolicyBundleResponse> {
  return (await loadEnginePrincipalPolicyHistory(input)).bundle;
}
