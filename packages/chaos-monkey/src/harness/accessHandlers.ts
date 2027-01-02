import { mayUse, seeFolder } from "./actors";
import { grantKey, named, namedUser } from "./chaosState";
import type { OperationHandlers } from "./operationHandler";

/**
 * Who may do what. Groups are Alice's alone, since she is the only admin of the
 * organization. Anybody with `admin` on a folder shares it with one person.
 */
export const accessHandlers: OperationHandlers<
  | "addToGroup"
  | "createGroup"
  | "removeFromGroup"
  | "revokeGroup"
  | "revokeUser"
  | "shareWithGroup"
  | "shareWithUser"
> = {
  addToGroup: {
    canApply: ({ groups, peers }, { group, user }) =>
      peers.some(({ name }) => name === user) &&
      groups.get(group)?.members.has(user) === false,
    async run(state, operation) {
      const { group, members } = named(state.groups, operation.group);
      const user = namedUser(state, operation.user);
      await state.world.addToGroup(state.alice, group, user);
      members.add(operation.user);
    },
  },
  createGroup: {
    canApply: ({ groups }, { group }) => !groups.has(group),
    async run({ alice, groups, world }, { group: name }) {
      const group = await world.createGroup(alice, name);
      groups.set(name, { group, members: new Set() });
    },
  },
  removeFromGroup: {
    canApply: ({ groups }, { group, user }) =>
      groups.get(group)?.members.has(user) === true,
    async run(state, operation) {
      const { group, members } = named(state.groups, operation.group);
      const user = namedUser(state, operation.user);
      await state.world.removeFromGroup(state.alice, group, user);
      members.delete(operation.user);
    },
  },
  revokeGroup: {
    canApply: ({ groupGrants }, { folder, group }) =>
      groupGrants.has(grantKey(folder, group)),
    async run({ alice, folders, groupGrants, groups, world }, operation) {
      const folder = named(folders, operation.folder);
      const { group } = named(groups, operation.group);
      await seeFolder(world, alice, folder);
      await world.revoke(alice, folder, group);
      groupGrants.delete(grantKey(operation.folder, operation.group));
    },
  },
  revokeUser: {
    canApply: (state, { actor, folder, user }) =>
      actor !== user &&
      mayUse(state, actor, folder, "admin") &&
      state.directGrants.has(grantKey(folder, user)),
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      await seeFolder(state.world, actor, folder);
      const user = namedUser(state, operation.user);
      await state.world.revoke(actor, folder, user);
      state.directGrants.delete(grantKey(operation.folder, operation.user));
    },
  },
  shareWithGroup: {
    canApply: ({ folders, groupGrants, groups }, { folder, group }) =>
      folders.has(folder) &&
      groups.has(group) &&
      !groupGrants.has(grantKey(folder, group)),
    async run({ alice, folders, groupGrants, groups, world }, operation) {
      const folder = named(folders, operation.folder);
      const { group } = named(groups, operation.group);
      await seeFolder(world, alice, folder);
      await world.shareWithGroup(alice, folder, group, operation.level);
      groupGrants.add(grantKey(operation.folder, operation.group));
    },
  },
  shareWithUser: {
    canApply: (state, { actor, folder, user }) =>
      actor !== user &&
      state.peers.some(({ name }) => name === user) &&
      state.folders.has(folder) &&
      mayUse(state, actor, folder, "admin") &&
      !state.directGrants.has(grantKey(folder, user)),
    async run(state, operation) {
      const actor = namedUser(state, operation.actor);
      const folder = named(state.folders, operation.folder);
      await seeFolder(state.world, actor, folder);
      const user = namedUser(state, operation.user);
      await state.world.shareWithUser(actor, folder, user);
      state.directGrants.add(grantKey(operation.folder, operation.user));
    },
  },
};
