import { createRuntimeCurrentOrganizationMutation } from "../../workflows/organizations/principalMutations/runtimeCurrentOrganizationMutation";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";

/**
 * Rotates the user's personal organization keys (`Admins` and `Members`
 * reserved groups, their directory, and all granted containers including the
 * personal root) after another device is removed from the user's device chain.
 *
 * Rotating runs best-effort after the removal has already committed: if the
 * client goes offline mid-rotation, the removal itself still succeeded and the
 * stale epochs can be rotated later.
 */
export async function rotatePersonalOrganizationAfterDeviceRemoval(input: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runtime: InternalRuntime;
  readonly stillCurrent: () => boolean;
}): Promise<void> {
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
    return;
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
    if (!mutateOrg) return;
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
    if (!input.stillCurrent()) return;
    const mutateCurrent = createCurrentPrincipalMutation({
      organizationId,
      runtime,
      signerUserId,
      signingFingerprint,
      signingKeyPair,
      stillCurrent: input.stillCurrent,
    });
    if (!mutateCurrent) return;
    await mutateCurrent(adminGroupId, { kind: "rotate" });
    if (!input.stillCurrent()) return;
    await mutateCurrent(memberGroupId, { kind: "rotate" });
  } catch (error) {
    input.logError(
      "Personal organization rotation after device removal failed",
      error,
    );
  }
}
