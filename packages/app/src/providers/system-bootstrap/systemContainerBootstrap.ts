import { awaitsRootSystemFolderNames } from "@tearleads/app-domain/stores/contactsSlotVersions";
import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";

/**
 * How long a signed-in install waits before it asks the account again after
 * a listing that could not answer. Nothing else is certain to rerun the
 * question: the tree does not change when a listing fails.
 */
export const ACCOUNT_LISTING_RETRY_MS = 5_000;
/** The longest pause between asks. The asking itself never stops. */
export const ACCOUNT_LISTING_RETRY_CEILING_MS = 60_000;

/**
 * The pause before asking the account again after `unansweredAsks`
 * consecutive listings could not answer: it doubles from `baseMs` up to the
 * ceiling, so an account that stays unreachable is asked once a minute, not
 * every five seconds.
 */
export function accountListingRetryDelayMs(
  unansweredAsks: number,
  baseMs: number = ACCOUNT_LISTING_RETRY_MS,
  ceilingMs: number = ACCOUNT_LISTING_RETRY_CEILING_MS,
): number {
  const doublings = Math.min(Math.max(unansweredAsks - 1, 0), 16);
  return Math.min(Math.max(ceilingMs, baseMs), baseMs * 2 ** doublings);
}

interface SystemContainerScope {
  /** Recognise an earlier-version Contacts folder by name. Defaults to true. */
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  /** Reports a listing that failed outright; it is then asked again. */
  readonly logError?:
    | ((message: string | Error, cause?: unknown) => void)
    | undefined;
  readonly store: ContainerContentsStore;
  readonly systemContainer: UserSystemContainer;
}

function findExistingSystemContainer(
  scope: SystemContainerScope,
): ContainerNode | null {
  return findUserSystemContainerNode(
    scope.store.getSnapshot().nodes,
    scope.systemContainer,
    scope.currentOrganizationId,
    scope.currentRootContainerId,
    { allowLegacyPersonalContacts: scope.allowLegacyPersonalContacts ?? true },
  );
}

/**
 * Lists the account root's folders and returns the copy of a system folder
 * this device should use: the account's own once the listing shows one,
 * otherwise this device's, or null when neither exists. "unknown" means the
 * listing could not answer yet: it failed or was refused, or it shows a
 * folder that may be Contacts and whose name has not downloaded.
 *
 * A signed-in device asks this before it creates or uploads a system folder.
 * A fresh install knows only the root, and two installs can derive different
 * slots for one folder, so a folder made from what the device holds alone can
 * give the account a second copy, which the API accepts.
 */
export async function resolveAccountSystemContainer(
  scope: SystemContainerScope,
  isCurrent: () => boolean = () => true,
): Promise<ContainerNode | null | "unknown"> {
  // "Listed" must mean the root's children were listed in this call: a
  // request that failed, or a crawl that listed other lanes, says nothing
  // about what the account holds.
  // A listing that rejects answers no more than one that reports failure,
  // and is asked again the same way: left to reject, it would end a
  // bootstrap run in its error state, which nothing retries.
  const listed = await scope.store
    .refreshRootLane({
      confirmRootChildListing: true,
      includeActiveRootChildLane: true,
    })
    .catch((error: unknown) => {
      scope.logError?.("Failed to list the account's system folders", error);
      return false;
    });
  if (!listed || !isCurrent()) return "unknown";
  const existing = findExistingSystemContainer(scope);
  if (existing && existing.syncState.status !== "local-only") return existing;
  // Only Contacts has a slot an install may be unable to derive, and so a
  // folder it knows by name alone.
  return scope.systemContainer.kind === "contacts" &&
    scope.allowLegacyPersonalContacts !== false &&
    awaitsRootSystemFolderNames(
      scope.store.getSnapshot().nodes,
      scope.systemContainer,
      scope.currentOrganizationId,
      scope.currentRootContainerId,
    )
    ? "unknown"
    : existing;
}

export async function ensureSystemBootstrapContainer(
  input: SystemContainerScope & {
    readonly isAuthenticated: boolean;
    /** False once the run's session or organization is no longer current. */
    readonly isCurrent?: (() => boolean) | undefined;
  },
): Promise<ContainerNode | null | "unknown"> {
  let existing = findExistingSystemContainer(input);
  if (!existing && input.isAuthenticated) {
    // Only the account can say that it has no such folder.
    const resolved = await resolveAccountSystemContainer(
      input,
      input.isCurrent,
    );
    if (resolved === "unknown") return "unknown";
    existing = resolved;
  }
  if (existing) {
    const hasConfiguredIcon =
      (existing.icon ?? null) === input.systemContainer.icon;
    // The main bootstrap pass is local-only: remote promotion is owned by
    // usePromoteLocalSystemContainers so the initial run does not both seed local
    // state and enqueue remote sync. If a local-only slot needs an icon correction,
    // keep that correction local and let the later promotion carry it up.
    if (!hasConfiguredIcon) {
      return input.store.ensureSystemContainer(
        existing.systemSlot ?? input.systemContainer.systemSlot,
        input.systemContainer.name,
        {
          deferRemoteBootstrap: true,
          deferRemoteSync:
            existing.syncState.status === "local-only" ? true : undefined,
          icon: input.systemContainer.icon,
          skipAdvancedManagedRoot: true,
        },
      );
    }
    return existing;
  }

  return input.store.ensureSystemContainer(
    input.systemContainer.systemSlot,
    input.systemContainer.name,
    {
      deferRemoteBootstrap: true,
      deferRemoteSync: true,
      icon: input.systemContainer.icon,
      skipAdvancedManagedRoot: true,
    },
  );
}
