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
import { findOrSyncOrgReadModel } from "./engineOrgMutationEnv";
import {
  mapLocalOrganizationPolicyHistoryPage,
  parseGroupPolicyHistoryPage,
  parseOrganizationPolicyHistoryPage,
} from "./engineOrgPolicyHistoryPage";
import { resolvePolicyReader } from "./enginePolicyReader";

interface PolicyHistoryPageInput {
  readonly apiBaseUrl: string;
  readonly beforeVersion?: number | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}

interface PolicyHistoryReader {
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
}

/**
 * A page that the server gave no answer about. The newest one is null. An older one
 * fails, so that nobody takes it for the end of the history.
 */
function withoutAnswer({ beforeVersion }: PolicyHistoryPageInput): null {
  if (beforeVersion === undefined) return null;
  throw new Error("Older policy history is unavailable");
}

/** Null if there is nobody to ask, or nothing says which head to ask for. */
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
  const readModel = await findOrSyncOrgReadModel(
    client,
    organizationId,
    userId,
    online,
  );
  return readModel ? { organizationId, readModel } : null;
}

/**
 * Zero-HTTP local-first verified snapshot of one page of the active
 * organization's policy history from SQLite. Works offline and before remote
 * authentication; returns `null` if no verified local history covers the head.
 */
export async function loadLocalEngineOrganizationPolicyHistory(input: {
  readonly beforeVersion?: number | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<OrganizationPolicyHistory | null> {
  const rmResponse = await input.client.dispatch({
    method: "getOrgReadModel",
    organizationId: input.organizationId,
    requesterUserId: input.userId,
  });
  const stateHash =
    rmResponse.kind === "orgReadModel"
      ? rmResponse.readModel.state?.organizationStateHash
      : null;
  if (!stateHash) return null;
  const pageResponse = await input.client.dispatch({
    input: {
      ...(input.beforeVersion === undefined
        ? {}
        : { beforeVersion: input.beforeVersion }),
      organizationId: input.organizationId,
      pinnedStateHash: stateHash,
      principalId: input.organizationId,
      principalType: "organization",
    },
    method: "getLocalPolicyHistoryPage",
  });
  if (pageResponse.kind !== "localPolicyHistoryPage" || !pageResponse.page) {
    return null;
  }
  return mapLocalOrganizationPolicyHistoryPage(
    pageResponse.page,
    input.organizationId,
  );
}

/** One page of what each version of the organization's policy changed. */
export async function loadEngineOrganizationPolicyHistory(
  input: PolicyHistoryPageInput,
): Promise<OrganizationPolicyHistory | null> {
  const reader = await openPolicyHistoryReader(input);
  const stateHash = reader?.readModel.state?.organizationStateHash;
  if (!reader || !stateHash) return withoutAnswer(input);
  const { organizationId } = reader;
  const page = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.beforeVersion === undefined
      ? {}
      : { beforeVersion: input.beforeVersion }),
    operation: "loadPolicyHistoryPage",
    organizationId,
    pinnedStateHash: stateHash,
    principalId: organizationId,
    principalType: "organization",
  });
  return parseOrganizationPolicyHistoryPage(page, organizationId);
}

/** One page of what each version of a group's policy changed. */
export async function loadEngineGroupPolicyHistory(
  input: PolicyHistoryPageInput & { readonly groupId: string },
): Promise<OrganizationGroupPolicyHistory | null> {
  const reader = await openPolicyHistoryReader(input);
  if (!reader) return withoutAnswer(input);
  const { organizationId, readModel } = reader;
  const { client, groupId } = input;
  const group = readModel.groups.find((item) => item.groupId === groupId);
  if (!group?.stateHash) return withoutAnswer(input);
  const page = await runEngineRemoteOrgWorkflow(client, {
    ...(input.beforeVersion === undefined
      ? {}
      : { beforeVersion: input.beforeVersion }),
    operation: "loadPolicyHistoryPage",
    organizationId,
    pinnedStateHash: group.stateHash,
    principalId: groupId,
    principalType: "group",
  });
  return parseGroupPolicyHistoryPage(page, organizationId, groupId);
}
