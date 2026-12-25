import type { EngineRemotePolicyHistorySignerInput } from "@tearleads/core/engine-wasm";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import {
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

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
  return { bundle };
}

export async function loadEnginePrincipalPolicyBundle(
  input: Parameters<typeof loadEnginePrincipalPolicyHistory>[0],
): Promise<PrincipalPolicyBundleResponse> {
  return (await loadEnginePrincipalPolicyHistory(input)).bundle;
}
