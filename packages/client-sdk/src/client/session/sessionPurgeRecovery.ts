import type { ApiClient } from "@tearleads/api-client";
import {
  createApiUserDeviceChainSource,
  createUserDeviceChainResolver,
} from "../../data/trustedUserIdentity";
import { resolveOrganizationBillingView } from "../../workflows/organizations";
import {
  loadOrganizationReplacementFinalizationRequest,
  removeOrganizationProvisioningAttempt,
  verifyOrganizationReplacementResponse,
} from "../../workflows/registration";
import { clearRemoteSyncState } from "../../workflows/sync";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import { sessionLifetime } from "./sessionLifetime";
import { PurgedOrganizationRecoveryBillingRequiredError } from "./sessionRecoveryErrors";
import type {
  CreateOrganizationOptions,
  SessionContext,
  SessionCreateOrganizationResult,
  SessionRecoverOrganizationResult,
} from "./sessionTypes";

interface SessionPurgeRecoveryDependencies {
  api: Pick<ApiClient, "clearWriterProjectionCaches">;
  database: Pick<Database, "requireExecSql">;
  identity: Pick<Identity, "snapshot">;
  identityTrustDomain?: string | null | undefined;
  log: (message: string) => void;
}

interface SessionPurgeRecoveryContext {
  createOrganization: (
    options?: CreateOrganizationOptions,
    replacesOrganizationId?: string,
  ) => Promise<SessionCreateOrganizationResult | null>;
  organizationId: string | null;
  setContext: (context: SessionContext) => void;
  userId: string | null;
}

function requireReplacementCanSync(
  replacement: SessionCreateOrganizationResult,
  billing: Awaited<ReturnType<ApiClient["getOrganizationBilling"]>>,
): void {
  if (!billing) {
    throw new Error("Replacement organization billing could not be loaded");
  }
  if (!resolveOrganizationBillingView(billing, Date.now()).canSync) {
    throw new PurgedOrganizationRecoveryBillingRequiredError(
      replacement.organizationId,
      billing.status,
      replacement.containerId,
    );
  }
}

export async function clearSessionRemoteSyncState(
  dependencies: SessionPurgeRecoveryDependencies,
  session: SessionPurgeRecoveryContext,
  organizationId: string,
) {
  const lifetime = sessionLifetime(session);
  const isCurrent = lifetime.capture();
  const execSql = lifetime.bind(
    dependencies.database.requireExecSql("clearRemoteSyncState"),
  );
  const result = await clearRemoteSyncState(execSql, {
    organizationId,
  });
  if (!isCurrent()) return result;
  dependencies.api.clearWriterProjectionCaches();
  if (session.organizationId === organizationId) {
    session.setContext({ containerId: null, organizationId: null });
  }
  dependencies.log("Remote sync state cleared");
  return result;
}

async function verifyFinalizedReplacement(
  finalizedReplacement: Awaited<ReturnType<ApiClient["createOrganization"]>>,
  replacement: SessionCreateOrganizationResult,
  replacesOrganizationId: string,
  userId: string,
  identitySnapshot: Identity["snapshot"],
  identityTrustDomain: string | null | undefined,
  api: Pick<ApiClient, "createOrganization"> &
    Partial<Pick<ApiClient, "getUserDeviceChainResult">>,
): Promise<void> {
  if (
    !finalizedReplacement ||
    finalizedReplacement.organizationId !== replacement.organizationId ||
    finalizedReplacement.rootContainerId !== replacement.containerId ||
    finalizedReplacement.userId !== userId
  ) {
    throw new Error("Organization replacement finalization was inconsistent");
  }
  const { encapsulationKeyPair, signingKeyPair } = identitySnapshot;
  if (!signingKeyPair) {
    throw new Error(
      "Organization replacement requires the current signing identity",
    );
  }
  const getUserDeviceChainResult = api.getUserDeviceChainResult;
  const chainResolver = getUserDeviceChainResult
    ? createUserDeviceChainResolver(
        createApiUserDeviceChainSource({
          getUserDeviceChainResult: (targetUserId, afterVersion, options) =>
            getUserDeviceChainResult.call(
              api,
              targetUserId,
              afterVersion,
              options,
            ),
        }),
      )
    : null;
  await verifyOrganizationReplacementResponse({
    deviceSigner: chainResolver?.resolveDeviceSigner,
    encapsulationPublicKey: encapsulationKeyPair?.publicKey,
    identityTrustDomain: identityTrustDomain ?? undefined,
    replacesOrganizationId,
    response: finalizedReplacement,
    signingPublicKey: signingKeyPair.signingPublicKey,
    userDeviceChain: chainResolver?.resolveUserDeviceChain,
    userId,
  });
}

export async function recoverPurgedSessionOrganization(
  dependencies: SessionPurgeRecoveryDependencies & {
    api: Pick<
      ApiClient,
      | "clearWriterProjectionCaches"
      | "createOrganization"
      | "getOrganizationBilling"
    > &
      Partial<Pick<ApiClient, "getUserDeviceChainResult">>;
  },
  session: SessionPurgeRecoveryContext,
  organizationId: string,
  options: CreateOrganizationOptions | undefined,
): Promise<SessionRecoverOrganizationResult | null> {
  const identitySnapshot = dependencies.identity.snapshot;
  const sessionOrganizationId = session.organizationId;
  const userId = session.userId;
  if (!userId) {
    throw new Error("Purged organization recovery requires a current user");
  }
  const lifetime = sessionLifetime(session);
  const signInCurrent = lifetime.capture();
  const isRecoveryCurrent = () =>
    signInCurrent() &&
    dependencies.identity.snapshot === identitySnapshot &&
    session.organizationId === sessionOrganizationId &&
    session.userId === userId;
  const billing = await dependencies.api.getOrganizationBilling(organizationId);
  if (billing?.status !== "purged") {
    throw new Error(
      `Organization ${organizationId} cannot be recovered before its purge finishes`,
    );
  }
  if (!isRecoveryCurrent()) return null;
  const replacement = await session.createOrganization(options, organizationId);
  if (!replacement) return null;
  if (!isRecoveryCurrent()) return null;
  const replacementBilling = await dependencies.api.getOrganizationBilling(
    replacement.organizationId,
  );
  if (!isRecoveryCurrent()) return null;
  requireReplacementCanSync(replacement, replacementBilling);
  const execSql = lifetime.bind(
    dependencies.database.requireExecSql("recoverPurgedOrganization"),
  );
  const reset = await clearRemoteSyncState(
    execSql,
    {
      organizationId,
      replacement: {
        organizationId: replacement.organizationId,
        rootContainerId: replacement.containerId,
      },
    },
    isRecoveryCurrent,
  );
  if (!isRecoveryCurrent()) return null;
  const finalizationRequest =
    await loadOrganizationReplacementFinalizationRequest({
      execSql,
      replacedOrganizationId: organizationId,
      userId,
    });
  if (!isRecoveryCurrent()) return null;
  const finalizedReplacement =
    await dependencies.api.createOrganization(finalizationRequest);
  if (!isRecoveryCurrent()) return null;
  await verifyFinalizedReplacement(
    finalizedReplacement,
    replacement,
    organizationId,
    userId,
    identitySnapshot,
    dependencies.identityTrustDomain,
    dependencies.api,
  );
  const attemptRemoved = await removeOrganizationProvisioningAttempt({
    canCommit: isRecoveryCurrent,
    execSql,
    replacedOrganizationId: organizationId,
    userId,
  });
  if (!attemptRemoved || !isRecoveryCurrent()) return null;
  dependencies.api.clearWriterProjectionCaches();
  session.setContext({
    containerId: replacement.containerId,
    defaultOrganizationId: replacement.organizationId,
    organizationId: replacement.organizationId,
  });
  dependencies.log(
    `Purged organization replaced (${replacement.organizationId})`,
  );
  return {
    ...replacement,
    replacedOrganizationId: organizationId,
    reset,
  };
}
