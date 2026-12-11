import type {
  RemoveUserDeviceOutcome,
  RenameUserDeviceOutcome,
  UpdateUserDeviceDescriptorOutcome,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import { type Dispatch, useCallback, useEffect, useEffectEvent } from "react";
import { descriptorFromDraft } from "../../../components/identity/device-descriptor/deviceDescriptorText";
import { useLog } from "../../../providers/logging/LogProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import type { DevicesEvent, DevicesMutationState } from "./devicesState";

type SavingDescriptor = Extract<
  DevicesMutationState,
  { readonly status: "saving-descriptor" }
>;

function renameOutcomeError(
  outcome: Exclude<RenameUserDeviceOutcome, { readonly status: "renamed" }>,
): string {
  return outcome.status === "not_active"
    ? "That device is no longer active."
    : `Could not rename device: ${outcome.reason}`;
}

function describeOutcomeError(
  outcome: Exclude<
    UpdateUserDeviceDescriptorOutcome,
    { readonly status: "updated" }
  >,
): string {
  return outcome.status === "not_active"
    ? "That device is no longer active."
    : `Could not update device: ${outcome.reason}`;
}

function removeOutcomeError(
  outcome: Exclude<RemoveUserDeviceOutcome, { readonly status: "removed" }>,
): string {
  return outcome.status === "not_active"
    ? "That device was already removed."
    : `Could not remove device: ${outcome.reason}`;
}

function errorMessageOr(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * Saves a device's corrected descriptor on entering `saving-descriptor`, then
 * reads the list again. The save belongs to that state's request: a second
 * submit cannot start another, and a save that finishes after the section
 * unmounts or leaves the state changes nothing.
 */
export function useDeviceDescriptorSaveEffect(
  mutation: DevicesMutationState | null,
  dispatch: Dispatch<DevicesEvent>,
  refreshDevices: () => Promise<void>,
) {
  const tearleads = useTearleads();
  const scope = useTearleadsRuntime().state.domainScope;
  const { log, logError } = useLog();
  const saving = mutation?.status === "saving-descriptor" ? mutation : null;

  // Read at call time, so a new logger or SDK reference never restarts a save.
  const save = useEffectEvent(
    async (
      { deviceId, draft, request }: SavingDescriptor,
      isCurrent: () => boolean,
    ) => {
      const current = () => isCurrent() && tearleads.domainScope === scope;
      const finish = (error: string | null) =>
        dispatch({ error, request, type: "describe-finished" });
      try {
        const outcome = await tearleads.devices.updateDescriptor(
          deviceId,
          descriptorFromDraft(draft),
        );
        if (!current()) return;
        if (outcome.status !== "updated") {
          finish(describeOutcomeError(outcome));
          return;
        }
        log("Device platform updated");
        finish(null);
        await refreshDevices();
      } catch (error: unknown) {
        if (!current()) return;
        logError("Failed to update device platform", error);
        finish(errorMessageOr(error, "Could not update device."));
      }
    },
  );

  useEffect(() => {
    if (saving === null) return;
    let current = true;
    void save(saving, () => current);
    return () => {
      current = false;
    };
  }, [saving]);
}

export function useDevicesSectionActions(dispatch: Dispatch<DevicesEvent>) {
  const tearleads = useTearleads();
  const scope = useTearleadsRuntime().state.domainScope;
  const { log, logError } = useLog();

  const refreshDevices = useCallback(async () => {
    if (tearleads.domainScope !== scope) return;
    const request = Symbol("list-devices");
    dispatch({ request, type: "load" });
    try {
      const devices = await tearleads.devices.list();
      if (tearleads.domainScope !== scope) return;
      dispatch({ devices, request, type: "loaded" });
    } catch (error: unknown) {
      if (tearleads.domainScope !== scope) return;
      logError("Failed to load devices", error);
      dispatch({
        message: "Could not load account devices.",
        request,
        type: "load-failed",
      });
    }
  }, [dispatch, logError, scope, tearleads]);

  const renameDevice = useCallback(
    async (deviceId: string, draft: string) => {
      const request = Symbol("rename-device");
      dispatch({ request, type: "submit-rename" });
      try {
        const outcome = await tearleads.devices.rename(
          deviceId,
          draft.trim() || null,
        );
        if (tearleads.domainScope !== scope) return;
        if (outcome.status === "renamed") {
          log("Device renamed");
          dispatch({ error: null, request, type: "rename-finished" });
          await refreshDevices();
          return;
        }
        dispatch({
          error: renameOutcomeError(outcome),
          request,
          type: "rename-finished",
        });
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to rename device", error);
        dispatch({
          error: errorMessageOr(error, "Could not rename device."),
          request,
          type: "rename-finished",
        });
      }
    },
    [dispatch, log, logError, refreshDevices, scope, tearleads],
  );

  const removeDevice = useCallback(
    async (device: UserDeviceSummary) => {
      const request = Symbol("remove-device");
      dispatch({ request, type: "confirm-remove" });
      try {
        const outcome = await tearleads.devices.remove(device.deviceId);
        if (tearleads.domainScope !== scope) return;
        if (outcome.status === "removed") {
          log("Device removed");
          dispatch({ error: null, request, type: "remove-finished" });
          if (!outcome.thisInstall) await refreshDevices();
          return;
        }
        dispatch({
          error: removeOutcomeError(outcome),
          request,
          type: "remove-finished",
        });
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to remove device", error);
        dispatch({
          error: errorMessageOr(error, "Could not remove device."),
          request,
          type: "remove-finished",
        });
      }
    },
    [dispatch, log, logError, refreshDevices, scope, tearleads],
  );

  return { refreshDevices, removeDevice, renameDevice, scope };
}
