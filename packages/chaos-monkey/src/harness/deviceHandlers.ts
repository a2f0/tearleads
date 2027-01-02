import { removeDevice } from "@tearleads/bob-and-alice/harness/deviceRemoval";
import { primary } from "@tearleads/bob-and-alice/harness/world";
import {
  findDevice,
  isOffline,
  MAX_DEVICES_PER_USER,
  namedDevice,
  namedUser,
} from "./chaosState";
import type { OperationHandlers } from "./operationHandler";

/** What happens to the installs themselves. */
export const deviceHandlers: OperationHandlers<
  "goOffline" | "goOnline" | "newDevice" | "removeDevice" | "restartDevice"
> = {
  goOffline: {
    canApply(state, { device: label }) {
      const device = findDevice(state, label)?.device;
      // Alice's first device runs the organization and makes the faults.
      return (
        device !== undefined &&
        device !== primary(state.alice) &&
        !isOffline(device)
      );
    },
    async run(state, operation) {
      const { device } = namedDevice(state, operation.device);
      device.setOnline(false);
      // Until the requests that it had already made are answered.
      await device.idle();
    },
  },
  goOnline: {
    canApply(state, { device: label }) {
      const device = findDevice(state, label)?.device;
      return device !== undefined && isOffline(device);
    },
    async run(state, operation) {
      const { device } = namedDevice(state, operation.device);
      device.setOnline(true);
      await device.idle();
    },
  },
  newDevice: {
    canApply: ({ users }, { user }) =>
      users.some(
        ({ devices, name }) =>
          name === user && devices.length < MAX_DEVICES_PER_USER,
      ),
    run: (state, { user }) => state.world.newDevice(namedUser(state, user)),
  },
  removeDevice: {
    canApply(state, { by, device: label }) {
      const found = findDevice(state, label);
      const remover = findDevice(state, by);
      return (
        found !== null &&
        remover !== null &&
        found.user === remover.user &&
        found.user.devices.length > 1 &&
        // Alice's first device runs the organization and makes the faults.
        found.device !== primary(state.alice) &&
        !isOffline(remover.device)
      );
    },
    run(state, operation) {
      const { device, user } = namedDevice(state, operation.device);
      const { device: by } = namedDevice(state, operation.by);
      return removeDevice(state.world, user, device, by);
    },
  },
  restartDevice: {
    canApply: (state, { device }) => findDevice(state, device) !== null,
    run(state, operation) {
      const { device, user } = namedDevice(state, operation.device);
      return state.world.restartDevice(user, device, !isOffline(device));
    },
  },
};
