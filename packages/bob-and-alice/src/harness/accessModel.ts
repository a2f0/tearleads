/**
 * A deliberately naive reference for who may read and write what. Scenarios
 * apply every operation here and to the real system, then compare: the model
 * walks plain parent pointers and set memberships, so it knows nothing about
 * manifests, key epochs, or wraps, which is what makes it an independent
 * oracle for them.
 */

export type AccessLevel = "admin" | "read" | "write";

export type GrantSubject =
  | { readonly kind: "user"; readonly id: string }
  | { readonly kind: "group"; readonly id: string };

interface ModelContainer {
  parentId: string | null;
  readonly grants: Map<string, { subject: GrantSubject; level: AccessLevel }>;
}

export interface AttachedFile {
  readonly name: string;
  readonly text: string;
}

/** What somebody may have of one document. */
export interface KnownContent {
  readonly files: readonly AttachedFile[];
  readonly texts: readonly string[];
}

interface Purge {
  /** Who learns of it. */
  readonly readers: ReadonlySet<string>;
  /** The containers the document was in, and every one above them. */
  readonly from: ReadonlySet<string>;
  /** Whether one of these has moved since. */
  readonly isPathMoved: boolean;
}

interface ModelDocument {
  readonly containerIds: Set<string>;
  /**
   * Every text the document has held, oldest first, with each user who has
   * had read access at any moment since it was written: access includes
   * history, so any of them may have it.
   */
  readonly versions: { text: string; observers: Set<string> }[];
  /** The same for every file that it has had. */
  readonly files: {
    readonly file: AttachedFile;
    isAttached: boolean;
    readonly observers: Set<string>;
  }[];
  /** Null while nobody has purged the document. */
  purge: Purge | null;
}

const LEVEL_RANK: Record<AccessLevel, number> = { read: 1, write: 2, admin: 3 };

function subjectKey(subject: GrantSubject): string {
  return `${subject.kind}:${subject.id}`;
}

export class AccessModel {
  private readonly containers = new Map<string, ModelContainer>();
  private readonly documents = new Map<string, ModelDocument>();
  private readonly groups = new Map<string, Set<string>>();
  private readonly users = new Set<string>();
  private readonly moved = new Set<string>();

  addUser(userId: string): void {
    this.users.add(userId);
  }

  addContainer(input: {
    containerId: string;
    parentId: string | null;
    owner?: string | undefined;
  }): void {
    const container: ModelContainer = {
      parentId: input.parentId,
      grants: new Map(),
    };
    this.containers.set(input.containerId, container);
    if (input.owner) {
      this.grant(input.containerId, { kind: "user", id: input.owner }, "admin");
    }
  }

  moveContainer(containerId: string, parentId: string): void {
    this.requireContainer(containerId).parentId = parentId;
    this.moved.add(containerId);
    for (const document of this.documents.values()) {
      if (document.purge?.from.has(containerId)) {
        document.purge = { ...document.purge, isPathMoved: true };
      }
    }
    this.observeCurrentAccess();
  }

  grant(containerId: string, subject: GrantSubject, level: AccessLevel): void {
    this.requireContainer(containerId).grants.set(subjectKey(subject), {
      subject,
      level,
    });
    this.observeCurrentAccess();
  }

  revoke(containerId: string, subject: GrantSubject): void {
    this.requireContainer(containerId).grants.delete(subjectKey(subject));
  }

  addGroup(groupId: string, members: readonly string[]): void {
    this.groups.set(groupId, new Set(members));
  }

  addGroupMember(groupId: string, userId: string): void {
    this.requireGroup(groupId).add(userId);
    this.observeCurrentAccess();
  }

  removeGroupMember(groupId: string, userId: string): void {
    this.requireGroup(groupId).delete(userId);
  }

  addDocument(documentId: string, containerId: string, text: string): void {
    this.documents.set(documentId, {
      containerIds: new Set([containerId]),
      files: [],
      purge: null,
      versions: [],
    });
    this.recordVersion(documentId, text);
  }

  linkDocument(documentId: string, containerId: string): void {
    this.requireContainer(containerId);
    const document = this.requireDocument(documentId);
    if (document.purge) throw new Error(`${documentId} is purged already`);
    document.containerIds.add(containerId);
    this.moved.add(documentId);
    this.observeCurrentAccess();
  }

  unlinkDocument(documentId: string, containerId: string): void {
    const { containerIds, purge } = this.requireDocument(documentId);
    if (purge) throw new Error(`${documentId} is purged already`);
    if (containerIds.size === 1 && containerIds.has(containerId)) {
      throw new Error("A document keeps at least one link");
    }
    containerIds.delete(containerId);
    this.moved.add(documentId);
  }

  /**
   * Deletes the document for good. Nobody can read or write it any more. It is
   * taken out of all its containers but one first, in any order, and only who can
   * read that one learns of the purge: surely those who can read each of them.
   */
  purgeDocument(documentId: string): void {
    const document = this.requireDocument(documentId);
    if (document.purge) throw new Error(`${documentId} is purged already`);
    const places = [...document.containerIds];
    const readers = [...this.users].filter((userId) =>
      places.every((id) => this.containerLevel(userId, id) !== null),
    );
    document.purge = {
      from: new Set(places.flatMap((id) => this.containerPath(id))),
      isPathMoved: false,
      readers: new Set(readers),
    };
    document.containerIds.clear();
  }

  /**
   * Deletes the container and all that is in it for good. A document that is in
   * another one too stays there.
   */
  purgeContainer(containerId: string): void {
    this.requireContainer(containerId);
    const gone = new Set(
      [...this.containers.keys()].filter((id) =>
        this.containerPath(id).includes(containerId),
      ),
    );
    for (const [documentId, { containerIds }] of this.documents) {
      const inside = [...containerIds].filter((id) => gone.has(id));
      if (inside.length === 0) continue;
      if (inside.length === containerIds.size) this.purgeDocument(documentId);
      else for (const id of inside) this.unlinkDocument(documentId, id);
    }
    for (const id of gone) this.containers.delete(id);
  }

  hasContainer(containerId: string): boolean {
    return this.containers.has(containerId);
  }

  /** Who learns that the document was purged, or null if it was not. */
  purgedFor(documentId: string): ReadonlySet<string> | null {
    return this.requireDocument(documentId).purge?.readers ?? null;
  }

  /**
   * Whether a device may refuse the proof that the document was purged, because a
   * folder that it was in, or one above, has moved since. The device cannot tell
   * which came first: a server could hold a proof back until somebody has taken
   * the folder out of the Trash.
   */
  mayRefusePurge(documentId: string): boolean {
    return this.requireDocument(documentId).purge?.isPathMoved ?? false;
  }

  /** Whether the container ever moved, or the document changed containers. */
  hasMoved(id: string): boolean {
    return this.moved.has(id);
  }

  documentContainers(documentId: string): readonly string[] {
    return [...this.requireDocument(documentId).containerIds];
  }

  /** Applies an edit if the author may write; returns whether it applied. */
  edit(documentId: string, author: string, text: string): boolean {
    if (!this.canWrite(author, documentId)) {
      return false;
    }
    this.recordVersion(documentId, text);
    return true;
  }

  /** Attaches a file. No other one that is attached has its name. */
  attachFile(documentId: string, file: AttachedFile): void {
    const { files, purge } = this.requireDocument(documentId);
    if (purge) throw new Error(`${documentId} is purged already`);
    if (this.attachedFiles(documentId).some(({ name }) => name === file.name)) {
      throw new Error(`${documentId} has ${file.name} already`);
    }
    files.push({
      file,
      isAttached: true,
      observers: new Set(),
    });
    this.observeCurrentAccess();
  }

  detachFile(documentId: string, name: string): void {
    const { files, purge } = this.requireDocument(documentId);
    if (purge) throw new Error(`${documentId} is purged already`);
    const attached = files.find(
      ({ file, isAttached }) => isAttached && file.name === name,
    );
    if (!attached) throw new Error(`${documentId} has no ${name}`);
    attached.isAttached = false;
  }

  /** The files that every current reader of the document has, by name. */
  attachedFiles(documentId: string): readonly AttachedFile[] {
    return this.requireDocument(documentId)
      .files.filter(({ isAttached }) => isAttached)
      .map(({ file }) => file)
      .sort((one, other) => (one.name < other.name ? -1 : 1));
  }

  /** `containerId` and every container above it, nearest first. */
  containerPath(containerId: string): readonly string[] {
    const path = new Set<string>();
    let current: string | null = containerId;
    while (current !== null && !path.has(current)) {
      path.add(current);
      current = this.requireContainer(current).parentId;
    }
    return [...path];
  }

  /** The highest level `userId` holds on `containerId`, through any path. */
  containerLevel(userId: string, containerId: string): AccessLevel | null {
    let best: AccessLevel | null = null;
    for (const held of this.containerPath(containerId)) {
      for (const { subject, level } of this.requireContainer(
        held,
      ).grants.values()) {
        if (!this.subjectIncludes(subject, userId)) continue;
        if (best === null || LEVEL_RANK[level] > LEVEL_RANK[best]) {
          best = level;
        }
      }
    }
    return best;
  }

  documentLevel(userId: string, documentId: string): AccessLevel | null {
    let best: AccessLevel | null = null;
    for (const containerId of this.requireDocument(documentId).containerIds) {
      const level = this.containerLevel(userId, containerId);
      if (level && (best === null || LEVEL_RANK[level] > LEVEL_RANK[best])) {
        best = level;
      }
    }
    return best;
  }

  canRead(userId: string, documentId: string): boolean {
    return this.documentLevel(userId, documentId) !== null;
  }

  canWrite(userId: string, documentId: string): boolean {
    const level = this.documentLevel(userId, documentId);
    return level !== null && LEVEL_RANK[level] >= LEVEL_RANK.write;
  }

  latestText(documentId: string): string {
    const latest = this.requireDocument(documentId).versions.at(-1);
    if (!latest) throw new Error(`Document ${documentId} has no versions`);
    return latest.text;
  }

  /**
   * Texts a device of `userId` may still hold without current access:
   * revocation is forward-only, so whatever it could read before stays
   * possible, and nothing written after it lost access is.
   */
  textsVisibleWithoutAccess(userId: string, documentId: string): string[] {
    return this.requireDocument(documentId)
      .versions.filter((version) => version.observers.has(userId))
      .map((version) => version.text);
  }

  /** The same for files, also those that are not attached any more. */
  filesVisibleWithoutAccess(
    userId: string,
    documentId: string,
  ): readonly AttachedFile[] {
    return this.requireDocument(documentId)
      .files.filter(({ observers }) => observers.has(userId))
      .map(({ file }) => file);
  }

  /** Both, for every document. */
  allVisibleWithoutAccess(userId: string): ReadonlyMap<string, KnownContent> {
    return new Map(
      [...this.documents.keys()].map((documentId) => [
        documentId,
        {
          files: this.filesVisibleWithoutAccess(userId, documentId),
          texts: this.textsVisibleWithoutAccess(userId, documentId),
        },
      ]),
    );
  }

  private recordVersion(documentId: string, text: string): void {
    this.requireDocument(documentId).versions.push({
      text,
      observers: new Set(),
    });
    this.observeCurrentAccess();
  }

  /** Every current reader may now hold every version written so far. */
  private observeCurrentAccess(): void {
    for (const [documentId, { files, versions }] of this.documents) {
      // Only the text has a history that later readers get.
      const shown = [
        ...versions,
        ...files.filter(({ isAttached }) => isAttached),
      ];
      for (const userId of this.users) {
        if (!this.canRead(userId, documentId)) continue;
        for (const { observers } of shown) observers.add(userId);
      }
    }
  }

  private subjectIncludes(subject: GrantSubject, userId: string): boolean {
    return subject.kind === "user"
      ? subject.id === userId
      : this.requireGroup(subject.id).has(userId);
  }

  private requireContainer(containerId: string): ModelContainer {
    const container = this.containers.get(containerId);
    if (!container) throw new Error(`Unknown container ${containerId}`);
    return container;
  }

  private requireDocument(documentId: string): ModelDocument {
    const document = this.documents.get(documentId);
    if (!document) throw new Error(`Unknown document ${documentId}`);
    return document;
  }

  private requireGroup(groupId: string): Set<string> {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Unknown group ${groupId}`);
    return group;
  }
}
