import type {
  Folder,
  Group,
  SharedDocument,
  User,
  World,
} from "@tearleads/bob-and-alice/harness/world";

/** Deterministic 32-bit PRNG (Mulberry32) so any seed replays identically. */
export interface SeededRng {
  readonly next: () => number;
  readonly int: (maxExclusive: number) => number;
  readonly pick: <T>(items: readonly T[]) => T;
}

export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (maxExclusive: number): number =>
    Math.floor(next() * maxExclusive);
  const pick = <T>(items: readonly T[]): T => {
    const chosen = items[int(items.length)];
    if (chosen === undefined) throw new Error("Cannot pick from empty array");
    return chosen;
  };
  return { next, int, pick };
}

export interface TrackedGroup {
  readonly group: Group;
  readonly members: Set<string>;
}

export interface ChaosRunState {
  readonly world: World;
  readonly rng: SeededRng;
  readonly alice: User;
  readonly bob: User;
  readonly carol: User;
  readonly peers: readonly User[];
  readonly allUsers: readonly User[];
  readonly rootContainerIds: ReadonlyMap<string, string>;
  readonly folders: Folder[];
  /** Parent folder ID for each tracked folder (null for top-level under root). */
  readonly folderParents: Map<string, string | null>;
  readonly groups: TrackedGroup[];
  readonly documents: SharedDocument[];
  readonly directGrants: Set<string>;
  readonly groupGrants: Set<string>;
  /** Documents whose folder rotated its KEK without a subsequent write. */
  readonly staleBundleDocs: Set<string>;
  readonly cleanups: Array<() => void | Promise<void>>;
  readonly transcript: string[];
  stepIndex: number;
  editCounter: number;
}

export interface CandidateAction {
  readonly weight: number;
  readonly run: () => Promise<string>;
}

const MAX_FOLDERS = 4;
const MAX_GROUPS = 2;
const MAX_DOCUMENTS = 3;
const MAX_DEVICES_PER_USER = 2;

export function grantKey(folderId: string, subjectId: string): string {
  return `${folderId}:${subjectId}`;
}

export function nextEditText(
  state: ChaosRunState,
  actor: User,
  tag: string,
): string {
  state.editCounter += 1;
  return `step-${state.stepIndex}-rev-${state.editCounter}-${actor.name}-${tag}\n`;
}

function isInSubtree(
  folderParents: ReadonlyMap<string, string | null>,
  candidateFolderId: string,
  rootFolderId: string,
): boolean {
  let current: string | null | undefined = candidateFolderId;
  while (current !== null && current !== undefined) {
    if (current === rootFolderId) return true;
    current = folderParents.get(current);
  }
  return false;
}

function markSubtreeDocsStale(
  state: ChaosRunState,
  revokedFolderId: string,
): void {
  for (const doc of state.documents) {
    const linked = state.world.model.documentContainers(doc.documentId);
    if (
      linked.some((folderId) =>
        isInSubtree(state.folderParents, folderId, revokedFolderId),
      )
    ) {
      state.staleBundleDocs.add(doc.documentId);
    }
  }
}

function markGroupDocsStale(state: ChaosRunState, groupId: string): void {
  for (const folder of state.folders) {
    if (state.groupGrants.has(grantKey(folder.id, groupId))) {
      markSubtreeDocsStale(state, folder.id);
    }
  }
}

export function pushFolderAndDocumentCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  if (state.folders.length < MAX_FOLDERS) {
    candidates.push({
      weight: 1,
      async run() {
        const parent = state.rng.pick(state.folders);
        const name = `Folder-${state.folders.length + 1}`;
        const created = await state.world.createFolder(
          state.alice,
          parent,
          name,
        );
        state.folders.push(created);
        state.folderParents.set(created.id, parent.id);
        return `createFolder(${name} under ${parent.name})`;
      },
    });
  }
  if (state.documents.length < MAX_DOCUMENTS) {
    candidates.push({
      weight: 2,
      async run() {
        const folder = state.rng.pick(state.folders);
        const text = nextEditText(state, state.alice, "create");
        const doc = await state.world.createDocument(state.alice, folder, text);
        state.documents.push(doc);
        return `createDocument(doc#${state.documents.length} in ${folder.name})`;
      },
    });
  }
}

export function pushDocumentLinkCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  const linkable: Array<{ doc: SharedDocument; folder: Folder }> = [];
  const unlinkable: Array<{ doc: SharedDocument; folder: Folder }> = [];
  for (const doc of state.documents) {
    // Gap (#3625): `linkSet` currently rejects `contentKeyBundleStale: true`
    // with a false `invalid_shape document.link` incident until a write heals
    // the document's content-key bundle (pinned separately).
    if (state.staleBundleDocs.has(doc.documentId)) continue;
    const linked = state.world.model.documentContainers(doc.documentId);
    for (const folder of state.folders) {
      if (!linked.includes(folder.id)) {
        linkable.push({ doc, folder });
      } else if (linked.length > 1) {
        unlinkable.push({ doc, folder });
      }
    }
  }
  if (linkable.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { doc, folder } = state.rng.pick(linkable);
        await state.world.linkDocument(state.alice, doc, folder);
        return `linkDocument(${doc.documentId.slice(0, 8)} -> ${folder.name})`;
      },
    });
  }
  if (unlinkable.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { doc, folder } = state.rng.pick(unlinkable);
        await state.world.unlinkDocument(state.alice, doc, folder);
        return `unlinkDocument(${doc.documentId.slice(0, 8)} -x ${folder.name})`;
      },
    });
  }
}

export function pushDirectShareCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  const shareable: Array<{ folder: Folder; user: User }> = [];
  const revocable: Array<{ folder: Folder; user: User }> = [];
  for (const folder of state.folders) {
    for (const user of state.peers) {
      if (state.directGrants.has(grantKey(folder.id, user.userId))) {
        revocable.push({ folder, user });
      } else {
        shareable.push({ folder, user });
      }
    }
  }
  if (shareable.length > 0) {
    candidates.push({
      weight: 3,
      async run() {
        const { folder, user } = state.rng.pick(shareable);
        await state.world.shareWithUser(state.alice, folder, user);
        state.directGrants.add(grantKey(folder.id, user.userId));
        return `shareWithUser(${folder.name} -> ${user.name})`;
      },
    });
  }
  if (revocable.length > 0) {
    candidates.push({
      weight: 3,
      async run() {
        const { folder, user } = state.rng.pick(revocable);
        await state.world.revoke(state.alice, folder, user);
        state.directGrants.delete(grantKey(folder.id, user.userId));
        markSubtreeDocsStale(state, folder.id);
        return `revokeUser(${folder.name} -x ${user.name})`;
      },
    });
  }
}

function pushGroupMembershipCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  const addable: Array<{ tracked: TrackedGroup; user: User }> = [];
  const removable: Array<{ tracked: TrackedGroup; user: User }> = [];
  for (const tracked of state.groups) {
    for (const user of state.peers) {
      if (tracked.members.has(user.userId)) {
        removable.push({ tracked, user });
      } else {
        addable.push({ tracked, user });
      }
    }
  }
  if (addable.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { tracked, user } = state.rng.pick(addable);
        await state.world.addToGroup(state.alice, tracked.group, user);
        tracked.members.add(user.userId);
        return `addToGroup(${tracked.group.name} + ${user.name})`;
      },
    });
  }
  if (removable.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { tracked, user } = state.rng.pick(removable);
        await state.world.removeFromGroup(state.alice, tracked.group, user);
        tracked.members.delete(user.userId);
        markGroupDocsStale(state, tracked.group.id);
        return `removeFromGroup(${tracked.group.name} - ${user.name})`;
      },
    });
  }
}

function pushGroupGrantCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  const shareableGroups: Array<{ folder: Folder; tracked: TrackedGroup }> = [];
  const revocableGroups: Array<{ folder: Folder; tracked: TrackedGroup }> = [];
  for (const tracked of state.groups) {
    for (const folder of state.folders) {
      if (state.groupGrants.has(grantKey(folder.id, tracked.group.id))) {
        revocableGroups.push({ folder, tracked });
      } else {
        shareableGroups.push({ folder, tracked });
      }
    }
  }
  if (shareableGroups.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { folder, tracked } = state.rng.pick(shareableGroups);
        const level = state.rng.next() < 0.4 ? "read" : "write";
        await state.world.shareWithGroup(
          state.alice,
          folder,
          tracked.group,
          level,
        );
        state.groupGrants.add(grantKey(folder.id, tracked.group.id));
        return `shareWithGroup(${folder.name} -> ${tracked.group.name}:${level})`;
      },
    });
  }
  if (revocableGroups.length > 0) {
    candidates.push({
      weight: 2,
      async run() {
        const { folder, tracked } = state.rng.pick(revocableGroups);
        await state.world.revoke(state.alice, folder, tracked.group);
        state.groupGrants.delete(grantKey(folder.id, tracked.group.id));
        markSubtreeDocsStale(state, folder.id);
        return `revokeGroup(${folder.name} -x ${tracked.group.name})`;
      },
    });
  }
}

export function pushGroupCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  if (state.groups.length < MAX_GROUPS) {
    candidates.push({
      weight: 2,
      async run() {
        const name = `Group-${state.groups.length + 1}`;
        const group = await state.world.createGroup(state.alice, name);
        state.groups.push({ group, members: new Set() });
        return `createGroup(${name})`;
      },
    });
  }
  pushGroupMembershipCandidates(state, candidates);
  pushGroupGrantCandidates(state, candidates);
}

export function pushEditAndDeviceCandidates(
  state: ChaosRunState,
  candidates: CandidateAction[],
): void {
  candidates.push({
    weight: 5,
    async run() {
      const doc = state.rng.pick(state.documents);
      const actor = state.rng.pick(state.allUsers);
      const device = state.rng.pick(actor.devices);
      const canWrite = state.world.model.canWrite(actor.userId, doc.documentId);
      const localId = await device.sdk.documents.findLocalIdByDocumentId(
        doc.documentId,
      );
      if (
        !canWrite &&
        !localId &&
        !state.world.model.canRead(actor.userId, doc.documentId)
      ) {
        const text = nextEditText(state, state.alice, "edit");
        await state.world.editDocument(state.alice, doc, text);
        state.staleBundleDocs.delete(doc.documentId);
        return `editDocument(alice fallback on ${doc.documentId.slice(0, 8)})`;
      }
      const text = nextEditText(
        state,
        actor,
        canWrite ? "edit" : "refused-edit",
      );
      await state.world.editDocument(actor, doc, text, device);
      if (canWrite) state.staleBundleDocs.delete(doc.documentId);
      return `editDocument(${device.label} ${canWrite ? "authorized" : "unauthorized"} on ${doc.documentId.slice(0, 8)})`;
    },
  });

  candidates.push({
    weight: 2,
    async run() {
      const user = state.rng.pick(state.allUsers);
      const device = state.rng.pick(user.devices);
      await state.world.restartDevice(user, device);
      return `restartDevice(${device.label})`;
    },
  });

  const expandableUsers = state.allUsers.filter(
    (user) => user.devices.length < MAX_DEVICES_PER_USER,
  );
  if (expandableUsers.length > 0) {
    candidates.push({
      weight: 1,
      async run() {
        const user = state.rng.pick(expandableUsers);
        const added = await state.world.newDevice(user);
        return `newDevice(${added.label})`;
      },
    });
  }
}
