import type { ContainerShareAccessLevel } from "@tearleads/client-sdk";
import { type FormEvent, useCallback, useEffect, useRef } from "react";
import { runAfterBusyPaint } from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import { shareFailureLabel } from "../../shared/shareFailureLabel";
import type { ExplorerContainerInfoGrant } from "./containerInfoShareTargets";

/**
 * The session a share runs in. The share callbacks can outlive an
 * organization or identity switch, so this, not their identity, says whether
 * a pending share still belongs to the current runtime.
 */
export interface ExplorerShareScope {
  readonly domainScope: object;
  readonly organizationId: string | null | undefined;
  readonly signingFingerprint: string | null | undefined;
  readonly userId: string | null | undefined;
}

function sameShareScope(a: ExplorerShareScope, b: ExplorerShareScope) {
  return (
    a.domainScope === b.domainScope &&
    a.organizationId === b.organizationId &&
    a.signingFingerprint === b.signingFingerprint &&
    a.userId === b.userId
  );
}

/**
 * Captures the scope and container a share was started in and reports
 * whether they are still current. A share waits one frame for its busy panel
 * to paint before it runs, so a scope switch, a different container, or an
 * unmounted panel in that frame must stop the captured share rather than run
 * it against the replacement runtime.
 */
function useShareScopeGuard(
  shareScope: ExplorerShareScope,
  containerId: string,
): () => () => boolean {
  const latest = useRef({ containerId, mounted: false, shareScope });
  latest.current.containerId = containerId;
  latest.current.shareScope = shareScope;
  useEffect(() => {
    latest.current.mounted = true;
    return () => {
      latest.current.mounted = false;
    };
  }, []);

  return useCallback(() => {
    const captured = { ...latest.current };
    return () =>
      latest.current.mounted &&
      latest.current.containerId === captured.containerId &&
      sameShareScope(latest.current.shareScope, captured.shareScope);
  }, []);
}

type ContainerInfoShareSubmitMode = "share" | "update";

export type ContainerInfoShareSubmitState =
  | { readonly status: "idle" }
  | {
      readonly mode: ContainerInfoShareSubmitMode;
      readonly status: "submitting";
    };

export const INITIAL_SHARE_SUBMIT_STATE: ContainerInfoShareSubmitState = {
  status: "idle",
};

type ReloadWithOptimisticGrant = (options?: {
  optimisticGrant?: ExplorerContainerInfoGrant | null;
}) => Promise<void>;

interface ExplorerContainerInfoShareParams {
  canShareContainer: boolean;
  containerId: string;
  isSubmitting: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  reloadContainerInfo: ReloadWithOptimisticGrant;
  setSubmitState: (state: ContainerInfoShareSubmitState) => void;
  setPanelError: (error: string | null) => void;
  shareScope: ExplorerShareScope;
}

interface ExplorerContainerInfoGroupShareParams
  extends ExplorerContainerInfoShareParams {
  currentAccessLevel?: ContainerShareAccessLevel | undefined;
  draftShareAccessLevel: ContainerShareAccessLevel;
  draftShareGroupId: string;
  /**
   * The label the user picked the group by. Passed to the share so the SDK
   * can check it against the name committed in the signed group policy.
   */
  draftShareGroupName?: string | undefined;
  onSuccess?: (() => void) | undefined;
  shareWithGroup: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerShareAccessLevel,
    options: { expectedGroupName: string },
  ) => Promise<boolean>;
}

interface ExplorerContainerInfoUserShareParams
  extends ExplorerContainerInfoShareParams {
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerShareAccessLevel,
  ) => Promise<boolean>;
}

export interface ExplorerContainerInfoUserShareRequest {
  accessLevel: ContainerShareAccessLevel;
  currentAccessLevel?: ContainerShareAccessLevel | undefined;
  // The roster pick and the demo peer report their own failure.
  failureLabel: string;
  onSuccess?: (() => void) | undefined;
  userId: string;
}

// The shared submit body of the group and user share flows: run the share,
// surface why it failed, and optimistically fold the new grant into the
// panel's container info on success. The store throws if there is a reason to
// tell the user, and answers false for one that it has only logged.
// A share settling after a folder or session switch still ends the busy
// state, but its reload and label belong to the scope it started in.
async function runContainerInfoShare(params: {
  errorLabel: string;
  failureLabel: string;
  // Whether the scope the share was started in is still current.
  isCurrent: () => boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  mode: ContainerInfoShareSubmitMode;
  onSuccess?: (() => void) | undefined;
  optimisticGrant: ExplorerContainerInfoGrant;
  reloadContainerInfo: ReloadWithOptimisticGrant;
  setSubmitState: (state: ContainerInfoShareSubmitState) => void;
  setPanelError: (error: string | null) => void;
  share: () => Promise<boolean>;
}): Promise<void> {
  const {
    errorLabel,
    failureLabel,
    isCurrent,
    logError,
    mode,
    onSuccess,
    optimisticGrant,
    reloadContainerInfo,
    setSubmitState,
    setPanelError,
    share,
  } = params;
  setSubmitState({ mode, status: "submitting" });
  setPanelError(null);
  try {
    // Sharing seals keys on the main thread; paint the busy panel first so
    // its spinner keeps turning while that runs.
    const shared = await runAfterBusyPaint(isCurrent, share);
    if (shared === undefined || !isCurrent()) {
      return;
    }
    if (!shared) {
      setPanelError(failureLabel);
      return;
    }

    onSuccess?.();
    await reloadContainerInfo({ optimisticGrant });
  } catch (error) {
    // The panel shows a fixed label; keep the cause for diagnosis.
    logError(errorLabel, error);
    if (isCurrent()) {
      setPanelError(shareFailureLabel(error) ?? errorLabel);
    }
  } finally {
    setSubmitState(INITIAL_SHARE_SUBMIT_STATE);
  }
}

export function useExplorerContainerInfoGroupShare(
  params: ExplorerContainerInfoGroupShareParams,
) {
  const {
    canShareContainer,
    containerId,
    currentAccessLevel,
    draftShareAccessLevel,
    draftShareGroupId,
    draftShareGroupName,
    isSubmitting,
    logError,
    onSuccess,
    reloadContainerInfo,
    setSubmitState,
    setPanelError,
    shareWithGroup,
  } = params;
  const captureShareScope = useShareScopeGuard(params.shareScope, containerId);

  return useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (isSubmitting || !canShareContainer) {
        return;
      }

      if (!draftShareGroupId) {
        setPanelError(EXPLORER_LABELS.containerInfoChooseGroupError);
        return;
      }
      // Without the label the user chose, the SDK cannot bind the share to the
      // signed group name. The picker still shows the stale selection, so say
      // that the group went away rather than that none was chosen.
      if (!draftShareGroupName) {
        setPanelError(EXPLORER_LABELS.containerInfoChosenGroupUnavailableError);
        return;
      }
      if (currentAccessLevel === draftShareAccessLevel) {
        return;
      }

      const isUpdate = currentAccessLevel !== undefined;
      await runContainerInfoShare({
        errorLabel: isUpdate
          ? EXPLORER_LABELS.containerInfoUpdateGroupPermissionFailure
          : EXPLORER_LABELS.containerInfoShareGenericFailure,
        failureLabel: isUpdate
          ? EXPLORER_LABELS.containerInfoUpdateGroupPermissionFailure
          : EXPLORER_LABELS.containerInfoShareToGroupFailure,
        isCurrent: captureShareScope(),
        logError,
        mode: isUpdate ? "update" : "share",
        onSuccess,
        optimisticGrant: {
          accessLevel: draftShareAccessLevel,
          subjectId: draftShareGroupId,
          subjectType: "group",
        },
        reloadContainerInfo,
        setSubmitState,
        setPanelError,
        share: () =>
          shareWithGroup(
            containerId,
            draftShareGroupId,
            draftShareAccessLevel,
            {
              expectedGroupName: draftShareGroupName,
            },
          ),
      });
    },
    [
      canShareContainer,
      captureShareScope,
      containerId,
      currentAccessLevel,
      draftShareAccessLevel,
      draftShareGroupName,
      draftShareGroupId,
      isSubmitting,
      logError,
      onSuccess,
      reloadContainerInfo,
      setSubmitState,
      setPanelError,
      shareWithGroup,
    ],
  );
}

// The SDK authenticates recipients through direct self/link trust or signed
// Members history for every permission. A directory row only selects a user.
export function useExplorerContainerInfoUserShare(
  params: ExplorerContainerInfoUserShareParams,
) {
  const {
    canShareContainer,
    containerId,
    isSubmitting,
    logError,
    reloadContainerInfo,
    setSubmitState,
    setPanelError,
    shareWithUser,
  } = params;
  const captureShareScope = useShareScopeGuard(params.shareScope, containerId);

  return useCallback(
    async (request: ExplorerContainerInfoUserShareRequest) => {
      if (
        isSubmitting ||
        !canShareContainer ||
        request.currentAccessLevel === request.accessLevel
      ) {
        return;
      }

      await runContainerInfoShare({
        errorLabel: request.failureLabel,
        failureLabel: request.failureLabel,
        isCurrent: captureShareScope(),
        logError,
        mode: request.currentAccessLevel !== undefined ? "update" : "share",
        onSuccess: request.onSuccess,
        optimisticGrant: {
          accessLevel: request.accessLevel,
          subjectId: request.userId,
          subjectType: "user",
        },
        reloadContainerInfo,
        setSubmitState,
        setPanelError,
        share: () =>
          shareWithUser(containerId, request.userId, request.accessLevel),
      });
    },
    [
      canShareContainer,
      captureShareScope,
      containerId,
      isSubmitting,
      logError,
      reloadContainerInfo,
      setSubmitState,
      setPanelError,
      shareWithUser,
    ],
  );
}
