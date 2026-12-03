import { createRuntimeCurrentOrganizationMutation } from "../../workflows/organizations/principalMutations/runtimeCurrentOrganizationMutation";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";

export type PersonalOrgRotationOutcome =
  | { readonly rotated: true }
  | { readonly rotated: false; readonly reason: string };

/**
 * Rotates the user's personal organization keys (`Admins` and `Members`
 * reserved groups, their directory, and all granted containers including the
 * personal root) after another device is removed from the user's device chain.
 *
 * Returns whether rotation completed so `devices.remove()` can surface
 * `personalOrgRotated` to callers if rotation failed or the session ended
 * before completion.
 */
export async function rotatePersonalOrganizationAfterDeviceRemoval(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<PersonalOrgRotationOutcome> {
  const baseSnapshot = input.runtime.workflowInput();
  const organizationId = baseSnapshot.auth.defaultOrganizationId;
  const signerUserId = baseSnapshot.auth.userId;
  const signingFingerprint = baseSnapshot.crypto.signingFingerprint;
  const signingKeyPair = baseSnapshot.crypto.signingKeyPair;
  if (
    !organizationId ||
    !signerUserId ||
    !signingFingerprint ||
    !signingKeyPair ||
    !input.runtime.identityTrustDomain ||
    baseSnapshot.infra.dbStatus !== "ready" ||
    !input.stillCurrent()
  ) {
    return {
      rotated: false,
      reason: "Personal organization rotation prerequisites are unavailable",
    };
  }

  const runtime =
    baseSnapshot.auth.organizationId === organizationId
      ? baseSnapshot
      : {
          ...baseSnapshot,
          auth: { ...baseSnapshot.auth, organizationId },
        };

  try {
    const mutateOrg = createRuntimeCurrentOrganizationMutation(runtime);
    if (!mutateOrg) {
      return {
        rotated: false,
        reason: "Organization mutation runtime is unavailable",
      };
    }
    const { adminGroupId, memberGroupId } = await mutateOrg(
      {
        organizationId,
        signerUserId,
        stillCurrent: input.stillCurrent,
      },
      async (context) => ({
        adminGroupId: context.descriptor.adminGroupId,
        memberGroupId: context.descriptor.memberGroupId,
      }),
    );
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended before rotation" };
    }
    const mutateCurrent = createCurrentPrincipalMutation({
      organizationId,
      runtime,
      signerUserId,
      signingFingerprint,
      signingKeyPair,
      stillCurrent: input.stillCurrent,
    });
    if (!mutateCurrent) {
      return {
        rotated: false,
        reason: "Principal mutation runtime is unavailable",
      };
    }
    await mutateCurrent(adminGroupId, { kind: "rotate" });
    if (!input.stillCurrent()) {
      return { rotated: false, reason: "Sign-in ended during rotation" };
    }
    await mutateCurrent(memberGroupId, { kind: "rotate" });
    return { rotated: true };
  } catch (error) {
    input.logError(
      "Personal organization rotation after device removal failed",
      error,
    );
    return {
      rotated: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
