import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import type {
  OrganizationGroupPolicyHistory,
  OrganizationPolicyHistory,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  ensureAuthenticatedEngineSyncSession,
  isEngineSyncAuthenticated,
} from "../auth/engineAuthSessionHelpers";
import { runEngineRemoteOrgWorkflow } from "../engineRemoteWorkflow";
import { loadOrSyncOrgReadModel } from "./engineOrgMutationEnv";
import {
  parseGroupPolicyHistoryPage,
  parseOrganizationPolicyHistoryPage,
} from "./engineOrgPolicyHistoryPage";
import {
  resolvePolicyReader,
  resolvePolicyReaderSigners,
} from "./enginePolicyReader";

interface PolicyHistoryPageInput {
  readonly apiBaseUrl: string;
  readonly beforeVersion?: number | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}

interface PolicyHistoryReader {
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
  readonly signers: Awaited<ReturnType<typeof resolvePolicyReaderSigners>>;
}

async function openPolicyHistoryReader({
  apiBaseUrl,
  client,
  tearleads,
}: PolicyHistoryPageInput): Promise<PolicyHistoryReader | null> {
  const reader = await resolvePolicyReader({ apiBaseUrl, client, tearleads });
  if (!reader) return null;
  const { organizationId, userId } = reader;
  const online = tearleads.network.online;
  if (online) {
    await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  }
  // Without a session, as offline since sign-in, there is no server to ask.
  if (!(await isEngineSyncAuthenticated(client))) return null;
  // A new organization can be opened before its first read-model sync.
  const readModel = await loadOrSyncOrgReadModel(
    client,
    organizationId,
    userId,
    online,
  );
  const signers = await resolvePolicyReaderSigners({
    ...reader,
    apiBaseUrl,
    client,
    directoryUsers: readModel.directoryUsers,
  });
  return { organizationId, readModel, signers };
}

/** One page of what each version of the organization's policy changed. */
export async function loadEngineOrganizationPolicyHistory(
  input: PolicyHistoryPageInput,
): Promise<OrganizationPolicyHistory | null> {
  const reader = await openPolicyHistoryReader(input);
  const stateHash = reader?.readModel.state?.organizationStateHash;
  if (!reader || !stateHash) return null;
  const { organizationId, signers } = reader;
  const page = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.beforeVersion === undefined
      ? {}
      : { beforeVersion: input.beforeVersion }),
    operation: "loadPolicyHistoryPage",
    organizationId,
    pinnedStateHash: stateHash,
    principalId: organizationId,
    principalType: "organization",
    signers,
  });
  return parseOrganizationPolicyHistoryPage(page, organizationId);
}

/** One page of what each version of a group's policy changed. */
export async function loadEngineGroupPolicyHistory(
  input: PolicyHistoryPageInput & { readonly groupId: string },
): Promise<OrganizationGroupPolicyHistory | null> {
  const reader = await openPolicyHistoryReader(input);
  if (!reader) return null;
  const { organizationId, readModel, signers } = reader;
  const { client, groupId } = input;
  const group = readModel.groups.find((item) => item.groupId === groupId);
  if (!group?.stateHash) return null;
  const page = await runEngineRemoteOrgWorkflow(client, {
    ...(input.beforeVersion === undefined
      ? {}
      : { beforeVersion: input.beforeVersion }),
    operation: "loadPolicyHistoryPage",
    organizationId,
    pinnedStateHash: group.stateHash,
    principalId: groupId,
    principalType: "group",
    signers,
  });
  return parseGroupPolicyHistoryPage(page, organizationId, groupId);
}
