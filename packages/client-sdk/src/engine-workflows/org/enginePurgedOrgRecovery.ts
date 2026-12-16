import { PurgedOrganizationRecoveryBillingRequiredError } from "../../client/session/sessionRecoveryErrors";
import type {
  SessionCreateOrganizationResult,
  SessionRecoverOrganizationResult,
} from "../../client/session/sessionTypes";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveOrganizationBillingView } from "../../workflows/organizations/billing";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { loadEngineBilling } from "./engineOrgBilling";
import { createOrganizationViaEngine } from "./engineOrgProvision";

export interface RecoverEnginePurgedOrganizationInput {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly organizationProfileName?: string | undefined;
  readonly tearleads: Tearleads;
}

async function assertEnrolledDevice(
  client: EngineClient,
  apiOrigin: string,
  userId: string,
): Promise<void> {
  const enrolled = await client.dispatch({
    identityTrustDomain: apiOrigin,
    method: "getDeviceEnrollment",
    userId,
  });
  if (
    enrolled.kind !== "deviceEnrollment" ||
    enrolled.enrollment?.status !== "enrolled"
  ) {
    throw new Error(
      "Purged organization recovery requires an enrolled user device encryption key",
    );
  }
}

function assertReplacementCanSync(
  replacement: SessionCreateOrganizationResult,
  billing: Awaited<ReturnType<typeof loadEngineBilling>>,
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

async function finalizeReplacementOnServer(input: {
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly replacement: SessionCreateOrganizationResult;
  readonly userId: string;
}): Promise<void> {
  const data = await runEngineRemoteOrgWorkflow(input.client, {
    finalizeReplacement: true,
    operation: "createOrganization",
    replacesOrganizationId: input.organizationId,
    userId: input.userId,
  });
  const orgId = readNonEmptyString(readRecordField(data, "organizationId"));
  const rootId = readNonEmptyString(readRecordField(data, "rootContainerId"));
  const respUserId = readNonEmptyString(readRecordField(data, "userId"));
  if (
    orgId !== input.replacement.organizationId ||
    rootId !== input.replacement.containerId ||
    respUserId !== input.userId
  ) {
    throw new Error("Organization replacement finalization was inconsistent");
  }
}

async function runReplacementResetAndFinalize(input: {
  readonly apiOrigin: string;
  readonly client: EngineClient;
  readonly isCurrent: () => boolean;
  readonly isSameUserSession: () => boolean;
  readonly organizationId: string;
  readonly replacement: SessionCreateOrganizationResult;
  readonly tearleads: Tearleads;
  readonly userId: string;
}): Promise<SessionRecoverOrganizationResult | null> {
  const resetRes = await input.client.dispatch({
    method: "clearRemoteSyncState",
    params: {
      organizationId: input.organizationId,
      replacement: {
        identityTrustDomain: input.apiOrigin,
        organizationId: input.replacement.organizationId,
        rootContainerId: input.replacement.containerId,
        userId: input.userId,
      },
    },
  });
  if (resetRes.kind !== "remoteSyncStateCleared") {
    throw new Error("Unexpected engine response from clearRemoteSyncState");
  }
  // Local SQLite is now atomically rebound to the replacement organization.
  // As long as the same signed-in user session is still active (even if the
  // user navigated to another organization or refreshed identity state), finish
  // server finalization so local SQLite and the server cannot split-brain.
  if (!input.isSameUserSession()) return null;
  await finalizeReplacementOnServer({
    client: input.client,
    organizationId: input.organizationId,
    replacement: input.replacement,
    userId: input.userId,
  });
  // Only switch the active UI org context when the caller is still viewing the
  // original purged org under the same identity snapshot.
  if (!input.isCurrent()) return null;
  input.tearleads.session.setContext({
    containerId: input.replacement.containerId,
    defaultOrganizationId: input.replacement.organizationId,
    organizationId: input.replacement.organizationId,
  });
  return {
    containerId: input.replacement.containerId,
    organizationId: input.replacement.organizationId,
    replacedOrganizationId: input.organizationId,
    reset: resetRes.result,
  };
}

/**
 * Recovers a purged personal organization through the Rust engine:
 * verifies purge status + active device enrollment, provisions or adopts the
 * replacement organization, verifies replacement billing (`canSync`), executes
 * atomic local SQLite HKDF rebind (`clearRemoteSyncState`), and finalizes the
 * server replacement before switching session context.
 */
export async function recoverEnginePurgedOrganization(
  input: RecoverEnginePurgedOrganizationInput,
): Promise<SessionRecoverOrganizationResult | null> {
  const { apiBaseUrl, client, organizationId, organizationProfileName } = input;
  const { tearleads } = input;
  const identitySnapshot = tearleads.identity.snapshot;
  const sessionOrganizationId = tearleads.session.organizationId;
  const userId = tearleads.session.userId;
  if (!userId) {
    throw new Error("Purged organization recovery requires a current user");
  }
  const apiOrigin = apiBaseUrl ? resolveCanonicalApiOrigin(apiBaseUrl) : null;
  if (!apiOrigin) {
    throw new Error(
      "Purged organization recovery requires an identity trust domain",
    );
  }
  const sameSignIn = tearleads.session.captureSignIn();
  const isSameUserSession = () =>
    sameSignIn() && tearleads.session.userId === userId;
  const isCurrent = () =>
    isSameUserSession() &&
    tearleads.identity.snapshot === identitySnapshot &&
    tearleads.session.organizationId === sessionOrganizationId;

  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  if (!isCurrent()) return null;
  const sourceBilling = await loadEngineBilling(client, organizationId);
  if (sourceBilling?.status !== "purged") {
    throw new Error(
      `Organization ${organizationId} cannot be recovered before its purge finishes`,
    );
  }
  if (!isCurrent()) return null;
  await assertEnrolledDevice(client, apiOrigin, userId);
  if (!isCurrent()) return null;

  const replacement = await createOrganizationViaEngine(
    client,
    tearleads,
    apiBaseUrl,
    { organizationProfileName, replacesOrganizationId: organizationId },
  );
  if (!replacement || !isCurrent()) return null;
  const replacementBilling = await loadEngineBilling(
    client,
    replacement.organizationId,
  );
  if (!isCurrent()) return null;
  assertReplacementCanSync(replacement, replacementBilling);

  return runReplacementResetAndFinalize({
    apiOrigin,
    client,
    isCurrent,
    isSameUserSession,
    organizationId,
    replacement,
    tearleads,
    userId,
  });
}
