import { runEngineReadDocumentAccess } from "@tearleads/client-sdk/engine-workflows";
import {
  type AccessLevel,
  AccessModel,
  type GrantSubject,
} from "./accessModel";
import { startApiServer } from "./apiServer";
import { Device } from "./device";
import { readPreparedDocument } from "./documentReads";
import { RefusedEdits } from "./refusedEdits";
import { readServedKeyEpoch } from "./servedFolder";
import { trace } from "./trace";
import {
  createAdmitOnce,
  heldSummary,
  primary,
  requireWriteReachedApi,
  settleOrganizationMutation,
} from "./worldHelpers";
import type {
  Folder,
  Group,
  SharedDocument,
  User,
  WorldOptions,
} from "./worldTypes";

export type {
  Folder,
  Group,
  SharedDocument,
  User,
  WorldOptions,
} from "./worldTypes";

export { heldSummary, primary };

type Persistence = Pick<WorldOptions, "persistent">;

/**
 * Users, their devices, and the reference model, driven together. Each
 * operation runs through a real device first and is mirrored into the model
 * only once the device reports it settled, so `expectAccess` compares the
 * system against what was actually committed.
 */
export class World {
  readonly model = new AccessModel();
  private readonly users: User[] = [];
  /** The organization each joined member works in, by user id. */
  private readonly workingOrganizations = new Map<string, string>();
  /**
   * The edits devices keep without write access. A device may still show its
   * own; that discloses nothing.
   */
  readonly refusedEdits = new RefusedEdits();
  private readonly admitOnce = createAdmitOnce();

  private constructor(
    private readonly origin: string,
    readonly options: WorldOptions,
  ) {}

  static async create(options: WorldOptions = {}): Promise<World> {
    return new World(await startApiServer(), options);
  }

  private deviceOptions(overrides?: Persistence): WorldOptions {
    return overrides?.persistent !== undefined
      ? { ...this.options, persistent: overrides.persistent }
      : this.options;
  }

  async register(name: string, overrides?: Persistence): Promise<User> {
    const { device, keys } = await Device.register(
      this.origin,
      name,
      this.deviceOptions(overrides),
    );
    const user: User = { name, userId: device.userId, keys, devices: [device] };
    this.users.push(user);
    this.model.addUser(user.userId);
    this.model.addContainer({
      containerId: device.rootContainerId,
      owner: user.userId,
      parentId: null,
    });
    return user;
  }

  /** A fresh install of `user` with an empty local database. */
  async newDevice(user: User, overrides?: Persistence): Promise<Device> {
    const none = () => undefined;
    const [device] = await this.newPreparedDevice(user, none, overrides);
    return device;
  }

  /**
   * A fresh install that `prepare` changes before it signs in. Its first sync
   * starts with the sign-in, so a change made later can come too late for it.
   */
  async newPreparedDevice<T>(
    user: User,
    prepare: (device: Device) => T,
    overrides?: Persistence,
  ): Promise<[Device, T]> {
    const label = `${user.name}-device-${user.devices.length + 1}`;
    const device = await this.openBlankDevice(label, user, overrides);
    try {
      const prepared = prepare(device);
      if (await device.addDeviceSignIn()) {
        return [this.attachDevice(user, device), prepared];
      }
      throw new Error(`${label} could not log in`);
    } catch (error) {
      device.dispose();
      throw error;
    }
  }

  /** An install that has not signed in, with an empty database and no key but `user`'s. */
  openBlankDevice(
    label: string,
    user?: User,
    overrides?: Persistence,
  ): Promise<Device> {
    return Device.openBlank(
      this.origin,
      label,
      user?.keys,
      this.deviceOptions(overrides),
    );
  }

  /** Registers a newly paired or recovered device under `user`. */
  attachDevice(user: User, device: Device): Device {
    const organizationId = this.workingOrganizations.get(user.userId);
    if (organizationId) device.enterOrganization(organizationId);
    if (!user.devices.includes(device)) {
      user.devices.push(device);
    }
    return device;
  }

  async restartDevice(
    user: User,
    device: Device = primary(user),
    online = true,
  ): Promise<Device> {
    return this.replaceDevice(user, device, () => device.restart(online));
  }

  async reloadDevice(
    user: User,
    device: Device = primary(user),
    online = true,
  ): Promise<Device> {
    return this.replaceDevice(user, device, () => device.reload(online));
  }

  private async replaceDevice(
    user: User,
    device: Device,
    reopen: () => Promise<Device>,
  ): Promise<Device> {
    const index = user.devices.indexOf(device);
    if (index < 0) throw new Error("Device does not belong to this user");
    const next = await reopen();
    user.devices[index] = next;
    this.refusedEdits.handOver(device, next);
    return next;
  }

  root(user: User): Folder {
    return { id: primary(user).rootContainerId, name: `${user.name} root` };
  }

  /**
   * Adds `member` to `owner`'s organization roster (its Members group) from
   * `device`, by default the owner's first, and has every device of `member`
   * work inside that organization from now on.
   */
  async addToOrganization(
    owner: User,
    member: User,
    device: Device = primary(owner),
  ): Promise<void> {
    trace(`addToOrganization`);
    if (!owner.devices.includes(device))
      throw new Error(`${device.label} is not a device of ${owner.name}`);
    const directory = await device.sdk.organizations.loadDirectoryAndGroups();
    if (!directory) throw new Error(`${owner.name} has no directory`);
    await this.admitOnce(device, member);
    await device.sdk.organizations.addUserToGroup({
      expectedGroupName: "Members",
      groupId: directory.memberGroupId,
      targetUserId: member.userId,
    });
    await settleOrganizationMutation(device);
    const organizationId = device.organizationId;
    this.workingOrganizations.set(member.userId, organizationId);
    for (const memberDevice of member.devices)
      memberDevice.enterOrganization(organizationId);
  }

  async createFolder(
    actor: User,
    parent: Folder,
    name: string,
  ): Promise<Folder> {
    trace(`createFolder`);
    const device = primary(actor);
    const created = await (await device.tree()).createChild(parent.id, name);
    if (!created) throw device.failure(`could not create ${name}`);
    await device.idle();
    await requireWriteReachedApi(this, device, created.id, "create");
    this.model.addContainer({ containerId: created.id, parentId: parent.id });
    return { id: created.id, name };
  }

  async moveFolder(actor: User, folder: Folder, parent: Folder): Promise<void> {
    trace(`moveFolder`);
    const device = primary(actor);
    const moved = await (await device.tree()).moveContainer(
      folder.id,
      parent.id,
    );
    if (!moved) throw device.failure(`could not move ${folder.name}`);
    await device.idle();
    await requireWriteReachedApi(this, device, folder.id, "move");
    this.model.moveContainer(folder.id, parent.id);
  }

  async createDocument(
    actor: User,
    folder: Folder,
    text: string,
  ): Promise<SharedDocument> {
    trace(`createDocument`);
    const device = primary(actor);
    const localId = crypto.randomUUID();
    const containerId = folder.id;
    const store = device.sdk.documents.open({ containerId, localId });
    await store.setText(text);
    await device.idle();
    // A first write too large for one request leaves the document created
    // empty with its text still queued: that is not the document a scenario
    // asked for.
    await requireWriteReachedApi(this, device, localId, "create");
    const documentId = store.getSnapshot().documentId;
    if (!documentId) throw new Error(`${actor.name}'s document has no id`);
    this.model.addDocument(documentId, folder.id, text);
    return { documentId, containerId: folder.id };
  }

  /**
   * Edits from `device` (the actor's first device by default). An edit the
   * actor may make must apply locally and settle with nothing left pending.
   * A successful write clears prior refused edits for this document; reads on
   * other devices verify the committed text. A refused edit may stay parked;
   * the model ignores it, so an accepted refused edit appears as a mismatch
   * in `expectAccess`. A device that knows its user may only read does not take
   * the edit, so it has none to show or to send later.
   */
  async editDocument(
    actor: User,
    document: SharedDocument,
    text: string,
    device: Device = primary(actor),
  ): Promise<void> {
    trace(`editDocument`);
    const store = await readPreparedDocument(
      device,
      this.documentRef(document),
    );
    if (!store) throw device.failure("cannot open the document");
    const before = store.getSnapshot().text;
    await store.setText(text);
    const taken = store.getSnapshot().text === text;
    if (!this.model.edit(document.documentId, actor.userId, text)) {
      if (taken) {
        this.refusedEdits.add(device, document.documentId, before, text);
      }
      await device.idle().catch(() => undefined);
      return;
    }
    await device.idle();
    if (store.getSnapshot().text !== text) {
      throw device.failure("edit was not applied locally");
    }
    await requireWriteReachedApi(this, device, document.documentId, "edit");
    this.refusedEdits.forget(device, document.documentId);
  }

  /** The document with every container it is currently linked into. */
  documentRef(document: SharedDocument) {
    return {
      documentId: document.documentId,
      containerIds: this.model.documentContainers(document.documentId),
    };
  }

  async linkDocument(
    actor: User,
    document: SharedDocument,
    folder: Folder,
    device: Device = primary(actor),
  ) {
    trace(`linkDocument`);
    const note = await heldSummary(device, document);
    const linked = await device.sdk.containerContents
      .documentLinks()
      .linkDocumentToContainer({
        mergeDocumentSummary: () => undefined,
        note,
        setLinkedContainerIdsForDocument: () => undefined,
        targetContainerId: folder.id,
      });
    if (!linked) throw device.failure(`could not link into ${folder.name}`);
    await device.idle();
    await requireWriteReachedApi(this, device, document.documentId, "link");
    this.model.linkDocument(document.documentId, folder.id);
  }

  async unlinkDocument(
    actor: User,
    document: SharedDocument,
    folder: Folder,
    options?: { beforeSettle?: () => Promise<void>; timeoutMs?: number },
  ) {
    trace(`unlinkDocument`);
    const device = primary(actor);
    const note = await heldSummary(device, document);
    const unlinked = await device.sdk.containerContents
      .documentLinks()
      .unlinkDocumentFromContainer({
        mergeDocumentSummary: () => undefined,
        note,
        removedContainerId: folder.id,
        setLinkedContainerIdsForDocument: () => undefined,
      });
    if (!unlinked) throw device.failure(`could not unlink ${folder.name}`);
    await options?.beforeSettle?.();
    await device.idle(options?.timeoutMs);
    await requireWriteReachedApi(this, device, document.documentId, "unlink");
    this.model.unlinkDocument(document.documentId, folder.id);
  }

  async shareWithUser(
    actor: User,
    folder: Folder,
    recipient: User,
    device: Device = primary(actor),
  ) {
    trace(`shareWithUser`);
    await this.admitOnce(device, recipient);
    const shared = await (await device.tree()).shareWithUser(
      folder.id,
      recipient.userId,
      "write",
    );
    if (!shared) throw device.failure(`could not share ${folder.name}`);
    await device.idle();
    this.model.grant(
      folder.id,
      { kind: "user", id: recipient.userId },
      "write",
    );
  }

  async createGroup(actor: User, name: string): Promise<Group> {
    trace(`createGroup`);
    const device = primary(actor);
    const group = await device.sdk.organizations.createGroup(name);
    await settleOrganizationMutation(device);
    this.model.addGroup(group.groupId, []);
    return { id: group.groupId, name };
  }

  async addToGroup(actor: User, group: Group, member: User): Promise<void> {
    trace(`addToGroup`);
    const device = primary(actor);
    await this.admitOnce(device, member);
    await device.sdk.organizations.addUserToGroup({
      expectedGroupName: group.name,
      groupId: group.id,
      targetUserId: member.userId,
    });
    await settleOrganizationMutation(device);
    this.model.addGroupMember(group.id, member.userId);
  }

  async removeFromGroup(
    actor: User,
    group: Group,
    member: User,
    device: Device = primary(actor),
  ) {
    trace(`removeFromGroup`);
    await device.sdk.organizations.removeUserFromGroup({
      expectedGroupName: group.name,
      groupId: group.id,
      removedUserId: member.userId,
    });
    await settleOrganizationMutation(device);
    this.model.removeGroupMember(group.id, member.userId);
  }

  async shareWithGroup(
    actor: User,
    folder: Folder,
    group: Group,
    level: AccessLevel,
    device: Device = primary(actor),
  ): Promise<void> {
    trace(`shareWithGroup`);
    await device.holdFolder(folder.id);
    const shared = await (await device.tree()).shareWithGroup(
      folder.id,
      group.id,
      level,
      { expectedGroupName: group.name },
    );
    if (!shared) throw device.failure(`could not share with ${group.name}`);
    await device.idle();
    this.model.grant(folder.id, { kind: "group", id: group.id }, level);
  }

  async revoke(
    actor: User,
    folder: Folder,
    subject: User | Group,
    device: Device = primary(actor),
  ) {
    trace(`revoke`);
    const grant: GrantSubject =
      "userId" in subject
        ? { kind: "user", id: subject.userId }
        : { kind: "group", id: subject.id };
    await device.sdk.organizations.revokeGrant({
      containerId: folder.id,
      subjectId: grant.id,
      subjectType: grant.kind,
    });
    await settleOrganizationMutation(device);
    this.model.revoke(folder.id, grant);
  }

  /** The folder's current key epoch, as the API serves it to `actor`. */
  keyEpoch(actor: User, folder: Folder): Promise<number> {
    trace(`keyEpoch`);
    return readServedKeyEpoch(primary(actor), folder);
  }

  /** The document's current content-key epoch, as `actor` verifies it. */
  async contentKeyEpoch(
    actor: User,
    document: SharedDocument,
  ): Promise<number> {
    trace(`contentKeyEpoch`);
    const device = primary(actor);
    const access = await runEngineReadDocumentAccess(
      device.engine,
      document.documentId,
    );
    if (access.status !== "read") throw new Error("No content-key epoch");
    return access.contentKeyEpoch;
  }

  /**
   * The folder key epochs the document's current content key is wrapped
   * to, as the API serves them to `actor`. Behind the folder's own epoch,
   * a reader needs the folder keyring to open the document at all.
   */
  async bundleKeyEpochs(
    actor: User,
    document: SharedDocument,
  ): Promise<number[]> {
    const projection = await primary(actor)
      .sdk.containerContents.workflowRuntime()
      .apiClient.getDocumentWriterProjection(document.documentId);
    if (!projection) throw new Error("No document writer projection");
    return projection.contentKeyBundle.targets.map(
      (target) => target.containerKeyEpoch,
    );
  }

  get allUsers(): readonly User[] {
    return this.users;
  }

  dispose(): void {
    for (const user of this.users) {
      for (const device of user.devices) device.dispose();
    }
  }
}
