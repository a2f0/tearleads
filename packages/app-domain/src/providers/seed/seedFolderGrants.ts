import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import type { ContinuityFolder } from "../../document-types/continuity/continuityFolders";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import type { SeedRun } from "./seedDocument";
import { resolveSeedFolder } from "./seedFolderTarget";
import { type SeedSession, throwIfSeedAborted } from "./seedSession";

export interface SeededFolderGrants {
  /** New group grants created in this run. */
  readonly grants: number;
  /** Folders whose group grants were verified or created in this run. */
  readonly grantedFolderIds: ReadonlySet<string>;
}

export interface SeedFolderGrantsOptions {
  /**
   * Whether to apply each folder's declared group grants. Defaults to `true`;
   * set to `false` when only resolving granted folders for host-specific
   * sharing (such as demo peer sharing without derived roster groups).
   */
  readonly applyGroupGrants?: boolean | undefined;
  /** Before a granted-branch folder resolves. */
  readonly folderStarted?: ((folder: ContinuityFolder) => void) | undefined;
  /**
   * After a granted-branch folder resolves and before its group grants run;
   * `folderId` is null when the user moved the folder out of its parent.
   */
  readonly folderResolved?:
    | ((folder: ContinuityFolder, folderId: string | null) => Promise<void>)
    | undefined;
}

/** Whether `folder` or any descendant folder declares an explicit group grant. */
export function hasFolderGrants(folder: ContinuityFolder): boolean {
  return folder.grants.length > 0 || folder.folders.some(hasFolderGrants);
}

/** Grants each group its access, unless the group already holds it. */
export async function grantFolder(
  session: SeedSession,
  folderId: string,
  grants: ContinuityFolder["grants"],
): Promise<number> {
  const { sdk } = session;
  throwIfSeedAborted(session.signal);
  const state = await sdk.organizations.loadDirectoryAndGroups();
  if (!state) throw new Error("Could not read the organization's groups.");
  const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
  let granted = 0;
  for (const { group: name, access } of grants) {
    throwIfSeedAborted(session.signal);
    // The group the roster seed made or reused: never a built-in group or one
    // whose name does not open.
    const groupId = state.groups.find(
      (group) =>
        !group.isBuiltin && !group.nameUnreadable && group.name === name,
    )?.groupId;
    if (!groupId) throw new Error(`The group ${name} does not exist.`);
    const held = async () =>
      (await sdk.organizations.loadGroupContainers(groupId))?.containers.some(
        (container) =>
          container.containerId === folderId &&
          // A write grant already covers read.
          (container.accessLevel === access ||
            (access === "read" && container.accessLevel === "write")),
      ) ?? false;
    if (await held()) continue;
    const shared = await tree.shareWithGroup(folderId, groupId, access, {
      expectedGroupName: name,
    });
    if (!shared) throw new Error(`Could not share the folder with ${name}.`);
    granted += 1;
  }
  session.assertNoFailures();
  return granted;
}

async function provisionGrantedSubtree(
  run: SeedRun,
  folder: ContinuityFolder,
  grantedFolderIds: Set<string>,
  options: SeedFolderGrantsOptions,
  parentId: string,
): Promise<number> {
  if (!hasFolderGrants(folder)) return 0;
  const { tracer } = run.session;
  throwIfSeedAborted(run.session.signal);
  options.folderStarted?.(folder);
  const folderId = await tracer.span(`folder ${folder.name}`, () =>
    resolveSeedFolder(run, folder, parentId),
  );
  await options.folderResolved?.(folder, folderId);
  // The user moved the seed's folder out of its parent or to Trash: leave it,
  // its grants, and its subtree as they are.
  if (!folderId) return 0;
  run.folders.add(folderId);
  let grants = 0;
  if (options.applyGroupGrants !== false && folder.grants.length > 0) {
    grants += await tracer.span(`share ${folder.name}`, () =>
      grantFolder(run.session, folderId, folder.grants),
    );
    grantedFolderIds.add(folderId);
  }
  for (const child of folder.folders) {
    grants += await provisionGrantedSubtree(
      run,
      child,
      grantedFolderIds,
      options,
      folderId,
    );
  }
  return grants;
}

/**
 * Resolves only the dataset folders that carry group grants (plus any
 * ancestor folders needed to reach a nested granted folder) and applies
 * their grants, leaving ungranted folders and all documents untouched.
 */
export async function seedFolderGrants(
  run: SeedRun,
  folders: readonly ContinuityFolder[],
  options: SeedFolderGrantsOptions = {},
): Promise<SeededFolderGrants> {
  const grantedFolderIds = new Set<string>();
  let grants = 0;
  for (const folder of folders) {
    grants += await provisionGrantedSubtree(
      run,
      folder,
      grantedFolderIds,
      options,
      run.rootId,
    );
  }
  return { grants, grantedFolderIds };
}
