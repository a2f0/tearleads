import type {
  RemoveUserDeviceOutcome,
  RenameUserDeviceOutcome,
  UpdateUserDeviceDescriptorOutcome,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import { type Dispatch, useCallback } from "react";
import {
  type DeviceDescriptorDraft,
  descriptorFromDraft,
} from "../../../components/identity/device-descriptor/deviceDescriptorText";
import { useLog } from "../../../providers/logging/LogProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import type { DevicesEvent } from "./devicesState";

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

/** Saves a device's corrected descriptor, then reads the list again. */
export function useUpdateDeviceDescriptor(
  dispatch: Dispatch<DevicesEvent>,
  refreshDevices: () => Promise<void>,
) {
  const tearleads = useTearleads();
  const scope = useTearleadsRuntime().state.domainScope;
  const { log, logError } = useLog();
  return useCallback(
    async (deviceId: string, draft: DeviceDescriptorDraft) => {
      const request = Symbol("update-device-descriptor");
      dispatch({ request, type: "submit-describe" });
      try {
        const outcome = await tearleads.devices.updateDescriptor(
          deviceId,
          descriptorFromDraft(draft),
        );
        if (tearleads.domainScope !== scope) return;
        if (outcome.status === "updated") {
          log("Device platform updated");
          dispatch({ error: null, request, type: "describe-finished" });
          await refreshDevices();
          return;
        }
        dispatch({
          error: describeOutcomeError(outcome),
          request,
          type: "describe-finished",
        });
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to update device platform", error);
        dispatch({
          error: errorMessageOr(error, "Could not update device."),
          request,
          type: "describe-finished",
        });
      }
    },
    [dispatch, log, logError, refreshDevices, scope, tearleads],
  );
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
