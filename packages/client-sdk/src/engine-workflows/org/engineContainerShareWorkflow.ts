import type {
  EngineOrgReadModelResult,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { ContainerContentsStoreRuntime } from "../../client";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { isFolderKeyNotRenewedError } from "../engineErrorCode";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import {
  buildGroupShareSigners,
  buildUserShareTargetsAndSigners,
  checkGroupShareName,
  hasMatchingDirectUserGrant,
  listedGroupStateHash,
  loadContainerProjection,
  type ParsedGroupPolicyHead,
  parseGroupPolicyHead,
  parsePolicyHistoryCurrentBundle,
  resolveShareAuthorContext,
  resolveUserShareRecipientFingerprint,
  type ShareAuthorContext,
  verifyEngineRosterRecipient,
} from "./engineContainerShareHelpers";
import { commitEngineGroupContainerGrant } from "./engineGroupGrantCommit";
import { syncEngineOrgReadModelOnce } from "./engineOrgQueries";
import { readEngineGroupRole } from "./enginePolicyHistoryHelpers";
import {
  collectEnginePolicySigners,
  extractEngineExternalAuthorityHistoricalHeads,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

interface ShareContainerWithGroupInput {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}

async function commitOrDispatchGroupShare(
  input: ShareContainerWithGroupInput,
  resolved: {
    readonly ctx: ShareAuthorContext;
    readonly history: Readonly<Record<string, unknown>>;
    readonly parsedBundle: PrincipalPolicyBundleResponse | null;
    readonly parsedHead: ParsedGroupPolicyHead;
    readonly readModel: EngineOrgReadModelResult;
    readonly shareSigners: ReturnType<typeof buildGroupShareSigners>;
    readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
  },
): Promise<boolean> {
  const {
    accessLevel,
    apiBaseUrl,
    client,
    containerId,
    expectedGroupName,
    groupId,
    organizationId,
  } = input;
  const {
    ctx,
    history,
    parsedBundle,
    parsedHead,
    readModel,
    shareSigners,
    signers,
  } = resolved;

  // When the group's signed principal policy does not yet list this container
  // at the requested access level, mint/update the grant atomically via
  // `policy-commit` so the server accepts the signed principal grant index.
  if (parsedBundle) {
    const existingGrant = parsedBundle.currentGrants.find(
      (grant) => grant.containerId === containerId,
    );
    if (!existingGrant || existingGrant.accessLevel !== accessLevel) {
      return commitEngineGroupContainerGrant({
        accessLevel,
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        callerUserId: ctx.callerUserId,
        client,
        containerId,
        credentials: ctx.credentials,
        expectedGroupName,
        groupBundle: parsedBundle,
        groupId,
        organizationId,
        readModel,
        rootSigningKeyFingerprint: ctx.rootSigningKeyFingerprint,
        signer: ctx.signer,
        signerPublicKeys: shareSigners,
        signers,
      });
    }
  }

  const historicalHeads = extractEngineExternalAuthorityHistoricalHeads(
    readRecordField(history, "externalAuthority"),
  ).filter((h) => h.stateHash !== parsedHead.stateHash);
  const projection = await loadContainerProjection(client, containerId);
  if (!projection) return false;

  await runEngineRemoteContainerMutation(client, {
    author: ctx.credentials.author,
    ...(ctx.credentials.callerKeys
      ? { callerKeys: ctx.credentials.callerKeys }
      : {}),
    containerId,
    groupPolicies: [
      {
        ...parsedHead,
        ...(historicalHeads.length > 0 ? { historicalHeads } : {}),
        principalId: groupId,
      },
    ],
    operation: "share",
    projection,
    ...(readModel.appliedCursor
      ? { readModelCursor: readModel.appliedCursor }
      : {}),
    recipient: { accessLevel, kind: "group", principalId: groupId },
    signerPublicKeys: shareSigners,
  });
  return true;
}

function isStaleShareMutationError(error: unknown): boolean {
  if (error instanceof GroupShareNameMismatchError) return false;
  // The engine has read the folder and its people again itself.
  if (isFolderKeyNotRenewedError(error)) return false;
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    message.includes("manifest head is stale") ||
    message.includes("container_mutation_state_stale") ||
    message.includes("container_manifest_already_exists") ||
    message.includes("container_ancestor_rekeys_required") ||
    message.includes("conflict") ||
    message.includes("409") ||
    message.includes("stale")
  );
}

async function dispatchUserShareWithRetries(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly client: EngineClient;
  readonly containerId: string;
  readonly ctx: NonNullable<
    Awaited<ReturnType<typeof resolveShareAuthorContext>>
  >;
  readonly readModelCursor: string | null | undefined;
  readonly signerPublicKeys: ReturnType<
    typeof buildUserShareTargetsAndSigners
  >["signerPublicKeys"];
  readonly userId: string;
  readonly userTargets: ReturnType<
    typeof buildUserShareTargetsAndSigners
  >["userTargets"];
}): Promise<boolean> {
  const {
    accessLevel,
    client,
    containerId,
    ctx,
    readModelCursor,
    signerPublicKeys,
    userId,
    userTargets,
  } = input;
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const projection = await loadContainerProjection(
      client,
      containerId,
      attempt > 0,
    );
    if (!projection) return false;
    if (hasMatchingDirectUserGrant(projection, userId, accessLevel)) {
      return true;
    }
    try {
      await runEngineRemoteContainerMutation(client, {
        author: ctx.credentials.author,
        ...(ctx.credentials.callerKeys
          ? { callerKeys: ctx.credentials.callerKeys }
          : {}),
        containerId,
        operation: "share",
        projection,
        ...(readModelCursor ? { readModelCursor } : {}),
        recipient: { accessLevel, kind: "user", userId },
        signerPublicKeys,
        userTargets,
      });
      return true;
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleShareMutationError(error)) {
        continue;
      }
      throw error;
    }
  }
  return false;
}

export async function runEngineShareContainerWithUser(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
  readonly userId: string;
}): Promise<boolean> {
  const { accessLevel, client, containerId, organizationId, userId } = input;
  const ctx = await resolveShareAuthorContext(input);
  if (!ctx) return false;
  const recipientInfo = await resolveUserShareRecipientFingerprint({
    callerUserId: ctx.callerUserId,
    client,
    organizationId,
    rootSigningKeyFingerprint: ctx.rootSigningKeyFingerprint,
    userId,
  });
  if (!recipientInfo) return false;

  if (userId !== ctx.callerUserId) {
    await verifyEngineRosterRecipient({
      client,
      membersGroupId: recipientInfo.memberGroupId,
      membersStateHash: recipientInfo.memberGroupStateHash,
      organizationId,
      userId,
    });
  }

  const recipientTarget = await resolveEngineUserEncryptionTarget({
    client,
    expectedSigningKeyFingerprint: recipientInfo.expectedRecipientFp,
    organizationId,
    useCachedPin: true,
    userId,
  });
  if (!recipientTarget) return false;
  const callerTarget =
    ctx.callerUserId === userId
      ? recipientTarget
      : await resolveEngineUserEncryptionTarget({
          client,
          expectedSigningKeyFingerprint: ctx.rootSigningKeyFingerprint,
          organizationId,
          useCachedPin: true,
          userId: ctx.callerUserId,
        });
  if (!callerTarget) return false;

  const targets =
    callerTarget.userId !== recipientTarget.userId
      ? [callerTarget, recipientTarget]
      : [recipientTarget];
  const { signerPublicKeys, userTargets } = buildUserShareTargetsAndSigners(
    ctx.signerPublicKeys,
    targets,
  );
  return dispatchUserShareWithRetries({
    accessLevel,
    client,
    containerId,
    ctx,
    readModelCursor: recipientInfo.readModelCursor,
    signerPublicKeys,
    userId,
    userTargets,
  });
}

async function loadGroupShareReadModelTarget(input: {
  readonly callerUserId: string;
  readonly client: EngineClient;
  readonly forceSync: boolean;
  readonly groupId: string;
  readonly organizationId: string;
}) {
  const { callerUserId, client, forceSync, groupId, organizationId } = input;
  const readOnce = async () => {
    const res = await client.dispatch({
      method: "getOrgReadModel",
      organizationId,
      requesterUserId: callerUserId,
    });
    if (res.kind !== "orgReadModel") return null;
    const pinnedStateHash = listedGroupStateHash(res.readModel, groupId);
    return pinnedStateHash
      ? { pinnedStateHash, readModel: res.readModel }
      : null;
  };
  if (forceSync) {
    await syncEngineOrgReadModelOnce(
      client,
      organizationId,
      callerUserId,
    ).catch(() => undefined);
    return readOnce();
  }
  const initial = await readOnce();
  if (initial) return initial;
  await syncEngineOrgReadModelOnce(client, organizationId, callerUserId).catch(
    () => undefined,
  );
  return readOnce();
}

async function recordGroupShareNameMismatchIncident(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly organizationId: string;
}): Promise<void> {
  const trustDomain =
    (input.apiBaseUrl ? resolveCanonicalApiOrigin(input.apiBaseUrl) : null) ??
    readNonEmptyString(input.apiBaseUrl) ??
    null;
  try {
    await input.client.dispatch({
      input: {
        code: "object_mismatch",
        objectId: readNonEmptyString(input.containerId) ?? null,
        objectKind: "container",
        operation: "container.share.group",
        organizationId: readNonEmptyString(input.organizationId) ?? null,
        trustDomain,
      },
      method: "recordSecurityIncident",
    });
  } catch {
    // Incident recording is best-effort and must never mask the refusal.
  }
}

async function runGroupShareAttempt(
  input: ShareContainerWithGroupInput,
  ctx: NonNullable<Awaited<ReturnType<typeof resolveShareAuthorContext>>>,
  loaded: NonNullable<
    Awaited<ReturnType<typeof loadGroupShareReadModelTarget>>
  >,
): Promise<boolean> {
  const { client, expectedGroupName, groupId, organizationId } = input;
  const { pinnedStateHash, readModel } = loaded;
  const signers = await collectEnginePolicySigners({
    callerDeviceSigner: ctx.callerDeviceSigner,
    callerRootSigner: {
      signingKeyFingerprint: ctx.rootSigningKeyFingerprint,
      signingPublicKeyBase64: ctx.rootSigningPublicKeyBase64,
      userId: ctx.callerUserId,
    },
    client,
  });
  const history = await runEngineRemoteOrgWorkflow(client, {
    operation: "loadPolicyHistory",
    organizationId,
    pinnedStateHash,
    principalId: groupId,
    principalType: "group",
    signers,
  });
  const parsedBundle = parsePolicyHistoryCurrentBundle(history);
  const nameCheck = await checkGroupShareName({
    callerKeys: ctx.credentials.callerKeys,
    client,
    expectedGroupName,
    organizationId,
    parsedBundle,
    role: readEngineGroupRole(history),
  });
  if (nameCheck.status === "unverified") return false;
  if (nameCheck.status === "mismatch") {
    await recordGroupShareNameMismatchIncident({
      apiBaseUrl: input.apiBaseUrl,
      client,
      containerId: input.containerId,
      organizationId,
    });
    throw new GroupShareNameMismatchError(
      nameCheck.reason === "forbidden_characters"
        ? "Container share group name contains control or format characters"
        : "Container share group name does not match the signed group policy",
    );
  }
  const parsedHead = parseGroupPolicyHead(history);
  if (!parsedHead) return false;
  return commitOrDispatchGroupShare(input, {
    ctx,
    history,
    parsedBundle,
    parsedHead,
    readModel,
    shareSigners: buildGroupShareSigners(ctx.signerPublicKeys, signers),
    signers,
  });
}

export async function runEngineShareContainerWithGroup(
  input: ShareContainerWithGroupInput,
): Promise<boolean> {
  const { client, groupId, organizationId } = input;
  const ctx = await resolveShareAuthorContext(input);
  if (!ctx) return false;

  let loaded = await loadGroupShareReadModelTarget({
    callerUserId: ctx.callerUserId,
    client,
    forceSync: false,
    groupId,
    organizationId,
  });
  if (!loaded) return false;

  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      loaded = await loadGroupShareReadModelTarget({
        callerUserId: ctx.callerUserId,
        client,
        forceSync: true,
        groupId,
        organizationId,
      });
      if (!loaded) return false;
    }
    try {
      return await runGroupShareAttempt(input, ctx, loaded);
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleShareMutationError(error)) {
        continue;
      }
      throw error;
    }
  }
  return false;
}
