import {
  type ContinuityAssetReader,
  loadContinuityAssetsFromReader,
} from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import {
  type SeedProgressCallback,
  throwIfSeedAborted,
} from "@tearleads/app-domain/providers/seed/seedSession";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { type BrowserSeedOutcome, plural } from "./browserSeedOutcome";
import { createContinuityAssetFetcher } from "./continuityAssetFetcher";
import { runEngineContinuitySeed } from "./engineSeedRunner";
import { createLiveSeedSession } from "./liveSeedSession";
import {
  type SeedContinuityOwnerResult,
  seedContinuityOwner,
} from "./seedContinuityOwner";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

export interface RunBrowserContinuitySeedInput {
  readonly apiBaseUrl?: string | undefined;
  /** Override the default HTTP asset fetcher (used in tests). */
  readonly assetReader?: ContinuityAssetReader | undefined;
  readonly continuityAssetsUrl: string;
  /** When non-null, seeds and verifies through the Rust engine (`seedLocalContinuity` + `seedVerifyLocal`). */
  readonly engineClient?: EngineClient | null | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly peerLabel?: string | undefined;
  /** The roster members' derived accounts; null seeds without the roster. */
  readonly rosterAccounts?: SeedAccountHost | null | undefined;
  readonly sdk: Tearleads;
  readonly shareFoldersWithUserId?: string | null | undefined;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runBrowserContinuitySeed(
  input: RunBrowserContinuitySeedInput,
): Promise<BrowserSeedOutcome> {
  if (input.engineClient) {
    if (input.rosterAccounts || input.shareFoldersWithUserId) {
      throw new Error(
        "Continuity roster and peer folder sharing are not yet supported on the Rust engine path.",
      );
    }
    return runEngineContinuitySeed({
      ...input,
      engineClient: input.engineClient,
    });
  }
  const { log, onProgress, sdk, signal, trace } = input;
  throwIfSeedAborted(signal);
  onProgress?.({ step: "Downloading and verifying Continuity dataset" });
  const reader =
    input.assetReader ??
    createContinuityAssetFetcher(input.continuityAssetsUrl, signal);
  const assets = await loadContinuityAssetsFromReader(reader);
  throwIfSeedAborted(signal);
  trace?.phase("assets-loaded");

  const session = createLiveSeedSession({
    log,
    onExpectedFailure: trace?.expectedFailure,
    sdk,
    signal,
  });
  const result = await seedContinuityOwner(session, {
    assets,
    onPhase: trace?.phase,
    onProgress,
    rosterAccounts: input.rosterAccounts,
    shareFoldersWithUserId: input.shareFoldersWithUserId,
  });
  throwIfSeedAborted(signal);
  trace?.summary({
    additions: result.additions + result.edits,
    folders: result.folders,
    kind: "continuity",
    left: result.left,
    members: result.rosterMembers,
    purged: result.purged,
    shared: result.sharedFolders,
    synced: result.synced,
  });

  const details: string[] = [
    `Synced ${plural(result.synced, "root document")} (contacts, notes, and files).`,
  ];
  if (result.purged > 0) {
    details.push(
      `Skipped ${plural(result.purged, "permanently deleted document")}.`,
    );
  }
  if (result.folders > 0) {
    const contents = [
      plural(result.notes, "note"),
      plural(result.files, "file"),
      ...(result.calendars > 0 ? [plural(result.calendars, "calendar")] : []),
    ];
    details.push(
      `Seeded ${plural(result.folders, "folder")} with ${contents.join(", ")}.`,
    );
  }
  details.push(...rosterDetails(result));
  if (result.admittedPeerToMembers) {
    const peerName = input.peerLabel ?? "peer";
    details.push(`Added ${peerName} to this workspace's Members group.`);
  }
  if (result.sharedFolders > 0) {
    const peerName = input.peerLabel ?? "peer";
    details.push(
      `Shared ${plural(result.sharedFolders, "folder")} with ${peerName}.`,
    );
  }
  if (result.left > 0) {
    details.push(
      `Left ${plural(result.left, "moved seeded folder")} unchanged.`,
    );
  }

  return {
    details,
    summary: `Seeded Continuity dataset (${plural(result.synced, "document")}, ${plural(result.folders, "folder")}).`,
  };
}

/** What the roster stage did, when it ran. */
function rosterDetails(result: SeedContinuityOwnerResult): string[] {
  if (result.rosterMembers === 0) return [];
  const details = [
    `Added ${plural(result.rosterMembers, "roster member")} with derived accounts.`,
  ];
  if (result.grants > 0) {
    details.push(`Granted ${plural(result.grants, "group")} folder access.`);
  }
  const made = result.additions + result.edits;
  details.push(
    made > 0
      ? `Members made ${plural(made, "addition")} to shared notes and files.`
      : "Members' additions were already in place.",
  );
  if (result.moved > 0) {
    details.push(
      `Skipped members' additions for ${plural(result.moved, "document")} moved out of its seeded folder.`,
    );
  }
  return details;
}
