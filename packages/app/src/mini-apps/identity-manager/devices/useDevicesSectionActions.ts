import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { type Dispatch, useCallback, useEffect, useEffectEvent } from "react";
import { descriptorFromDraft } from "../../../components/identity/device-descriptor/deviceDescriptorText";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  listEngineDevices,
  removeEngineDevice,
  renameEngineDevice,
  updateEngineDeviceDescriptor,
} from "../../../providers/engine/engineDevicesAndTwoFactor";
import { useLog } from "../../../providers/logging/LogProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import {
  type BusyDevicesMutation,
  type DevicesEvent,
  type DevicesMutationState,
  isDevicesMutationBusy,
} from "./devicesState";

/**
 * How a commit ended: a line to log, or the error to show. `refresh` reads
 * the list again, as after a commit that found its device already gone.
 */
type CommitOutcome =
  | {
      readonly status: "done";
      readonly message: string;
      readonly refresh: boolean;
    }
  | {
      readonly status: "refused";
      readonly error: string;
      readonly refresh: boolean;
    };

/** What to log and show when a commit throws. */
const COMMIT_FAILURES = {
  removing: {
    fallback: "Could not remove device.",
    log: "Failed to remove device",
  },
  renaming: {
    fallback: "Could not rename device.",
    log: "Failed to rename device",
  },
  "saving-descriptor": {
    fallback: "Could not update device.",
    log: "Failed to update device platform",
  },
} as const satisfies Record<
  BusyDevicesMutation["status"],
  { readonly fallback: string; readonly log: string }
>;

function formatRefusedDeviceOutcome(
  outcome:
    | { readonly status: "not_active" }
    | { readonly reason: string; readonly status: "unavailable" },
  failurePrefix: string,
): CommitOutcome {
  return outcome.status === "not_active"
    ? {
        error: "That device is no longer active.",
        refresh: true,
        status: "refused",
      }
    : {
        error: `${failurePrefix}: ${outcome.reason}`,
        refresh: false,
        status: "refused",
      };
}

async function commitRenameMutation(
  tearleads: Tearleads,
  mutation: Extract<BusyDevicesMutation, { readonly status: "renaming" }>,
  engineClient: EngineClient | null,
): Promise<CommitOutcome> {
  const nextLabel = mutation.draft.trim() || null;
  const outcome = engineClient
    ? await renameEngineDevice(
        engineClient,
        tearleads,
        mutation.deviceId,
        nextLabel,
      )
    : await tearleads.devices.rename(mutation.deviceId, nextLabel);
  return outcome.status === "renamed"
    ? { message: "Device renamed", refresh: true, status: "done" }
    : formatRefusedDeviceOutcome(outcome, "Could not rename device");
}

async function commitDescriptorMutation(
  tearleads: Tearleads,
  mutation: Extract<
    BusyDevicesMutation,
    { readonly status: "saving-descriptor" }
  >,
  engineClient: EngineClient | null,
): Promise<CommitOutcome> {
  const nextDescriptor = descriptorFromDraft(mutation.draft);
  const outcome = engineClient
    ? await updateEngineDeviceDescriptor(
        engineClient,
        tearleads,
        mutation.deviceId,
        nextDescriptor,
      )
    : await tearleads.devices.updateDescriptor(
        mutation.deviceId,
        nextDescriptor,
      );
  return outcome.status === "updated"
    ? { message: "Device platform updated", refresh: true, status: "done" }
    : formatRefusedDeviceOutcome(outcome, "Could not update device");
}

async function commitMutation(
  tearleads: Tearleads,
  mutation: BusyDevicesMutation,
  engineClient: EngineClient | null,
): Promise<CommitOutcome> {
  switch (mutation.status) {
    case "renaming":
      return commitRenameMutation(tearleads, mutation, engineClient);
    case "saving-descriptor":
      return commitDescriptorMutation(tearleads, mutation, engineClient);
    case "removing": {
      const outcome = engineClient
        ? await removeEngineDevice(
            engineClient,
            tearleads,
            mutation.device.deviceId,
          )
        : await tearleads.devices.remove(mutation.device.deviceId);
      if (outcome.status === "removed") {
        // Removing this install signs it out; there is no list to read.
        return {
          message: "Device removed",
          refresh: !outcome.thisInstall,
          status: "done",
        };
      }
      return outcome.status === "not_active"
        ? {
            error: "That device was already removed.",
            refresh: true,
            status: "refused",
          }
        : {
            error: `Could not remove device: ${outcome.reason}`,
            refresh: false,
            status: "refused",
          };
    }
  }
}

function errorMessageOr(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * Reads the device list, and commits a rename, descriptor save, or removal on
 * entering its in-flight state. A commit belongs to that state's request: a
 * second submit cannot start another, and one that finishes after the section
 * unmounts, changes scope, or leaves the state changes nothing.
 */
export function useDevicesSectionActions(
  mutation: DevicesMutationState | null,
  dispatch: Dispatch<DevicesEvent>,
) {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const scope = useTearleadsRuntime().state.domainScope;
  const { log, logError } = useLog();

  /** Reads the list again, showing `error` beside it once it arrives. */
  const refreshDevices = useCallback(
    async (error: string | null = null) => {
      if (tearleads.domainScope !== scope) return;
      const request = Symbol("list-devices");
      dispatch({ error, request, type: "load" });
      try {
        const devices = engineClient
          ? await listEngineDevices(engineClient, tearleads)
          : await tearleads.devices.list();
        if (tearleads.domainScope !== scope) return;
        dispatch({ devices, request, type: "loaded" });
      } catch (loadError: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to load devices", loadError);
        dispatch({
          message: "Could not load account devices.",
          request,
          type: "load-failed",
        });
      }
    },
    [dispatch, engineClient, logError, scope, tearleads],
  );

  // Read at call time, so a new logger or SDK reference never restarts a commit.
  const commit = useEffectEvent(
    async (pending: BusyDevicesMutation, isCurrent: () => boolean) => {
      const current = () => isCurrent() && tearleads.domainScope === scope;
      const { request } = pending;
      try {
        const outcome = await commitMutation(tearleads, pending, engineClient);
        if (!current()) return;
        const error = outcome.status === "done" ? null : outcome.error;
        if (outcome.status === "done") log(outcome.message);
        dispatch({ error, request, type: "mutation-finished" });
        if (outcome.refresh) await refreshDevices(error);
      } catch (error: unknown) {
        if (!current()) return;
        const failure = COMMIT_FAILURES[pending.status];
        logError(failure.log, error);
        dispatch({
          error: errorMessageOr(error, failure.fallback),
          request,
          type: "mutation-finished",
        });
      }
    },
  );

  const busy =
    mutation !== null && isDevicesMutationBusy(mutation) ? mutation : null;
  useEffect(() => {
    if (busy === null) return;
    let current = true;
    void commit(busy, () => current);
    return () => {
      current = false;
    };
  }, [busy]);

  return { refreshDevices, scope };
}
