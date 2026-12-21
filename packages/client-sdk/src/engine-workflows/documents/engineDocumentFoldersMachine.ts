/** Where the new documents of the page go. */
export interface DocumentFolder {
  /** Null until the root of the organization is known. */
  readonly containerId: string | null;
  /** Whether what was made before a sign-in belongs here too. */
  readonly isOwn: boolean;
  readonly organizationId: string | null;
}

/**
 * What the page knows about the folders of waiting documents. `binding` counts
 * the sessions of the page with its engine, so that work from an earlier one can
 * be told apart.
 */
export type DocumentFoldersState =
  | { readonly binding: number; readonly status: "unbound" }
  | {
      readonly active: DocumentFolder;
      readonly binding: number;
      /** The last folder of every organization the page was in. */
      readonly folders: ReadonlyMap<string | null, string | null>;
      readonly status: "bound";
    };

export type DocumentFoldersEvent =
  /** The page is in this organization now, or learned its folder. */
  | { readonly folder: DocumentFolder; readonly type: "folder-set" }
  | { readonly type: "unbound" };

/** A folder to file a document into, as it was known when the work began. */
export interface FilingTarget {
  readonly binding: number;
  readonly containerId: string;
  readonly organizationId: string | null;
}

export const INITIAL_DOCUMENT_FOLDERS: DocumentFoldersState = {
  binding: 0,
  status: "unbound",
};

export function transitionDocumentFolders(
  state: DocumentFoldersState,
  event: DocumentFoldersEvent,
): DocumentFoldersState {
  if (event.type === "unbound")
    return { binding: state.binding, status: "unbound" };
  const { folder } = event;
  const isBound = state.status === "bound";
  const folders = new Map(isBound ? state.folders : []);
  folders.set(folder.organizationId, folder.containerId);
  if (folder.isOwn && folder.organizationId !== null) {
    folders.set(null, folder.containerId);
  }
  return {
    active: folder,
    binding: isBound ? state.binding : state.binding + 1,
    folders,
    status: "bound",
  };
}

/** Where a document of `organizationId` goes now, or null while it waits. */
export function filingTargetOf(
  state: DocumentFoldersState,
  organizationId: string | null,
): FilingTarget | null {
  if (state.status === "unbound") return null;
  const { active, binding } = state;
  const belongs =
    organizationId === active.organizationId ||
    (organizationId === null && active.isOwn);
  return belongs && active.containerId !== null
    ? {
        binding,
        containerId: active.containerId,
        organizationId: active.organizationId,
      }
    : null;
}

/** Whether the page is still in the session with its engine that `target` is of. */
export function isBindingCurrent(
  state: DocumentFoldersState,
  target: FilingTarget,
): boolean {
  return state.status === "bound" && state.binding === target.binding;
}

/**
 * Whether `target` still takes the documents of its organization. A switch to
 * another organization does not change that.
 */
export function isTargetCurrent(
  state: DocumentFoldersState,
  target: FilingTarget,
): boolean {
  return (
    state.status === "bound" &&
    isBindingCurrent(state, target) &&
    state.folders.get(target.organizationId) === target.containerId
  );
}
