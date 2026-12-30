import type {
  ApproveDevicePairingOutcome,
  DevicePairingCandidate,
  InspectDevicePairingOutcome,
} from "@tearleads/client-sdk";
import {
  approveEngineDevicePairing,
  formatShortDisplayId,
  inspectEngineDevicePairing,
  isEnginePairingCandidate,
} from "@tearleads/client-sdk/engine-workflows";
import { parseDevicePairingToken } from "@tearleads/crypto";
import { type Dispatch, useCallback } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  type DeviceDescriptorDraft,
  descriptorFromDraft,
} from "../device-descriptor/deviceDescriptorText";
import type { ApproveDevicePairingEvent } from "./approveDevicePairingState";

export function parsePairingQrString(raw: string): string | null {
  return parseDevicePairingToken(raw) ? raw.trim() : null;
}

export function formatShortDeviceId(deviceId: string): string {
  return formatShortDisplayId(deviceId);
}

function inspectOutcomeError(
  outcome: Exclude<InspectDevicePairingOutcome, { readonly status: "ready" }>,
): string {
  if (outcome.status === "invalid_token") {
    return "That pairing code is invalid. Scan the QR code or copy the full code from the new device.";
  }
  if (outcome.status === "not_found") {
    return "This pairing code was not found or has expired. Generate a new code on the other device.";
  }
  return `Could not verify pairing code: ${outcome.reason}`;
}

function approveOutcomeError(
  outcome: Exclude<
    ApproveDevicePairingOutcome,
    { readonly status: "approved" }
  >,
): string {
  if (outcome.status === "committed_not_delivered") {
    return `Device ${formatShortDeviceId(outcome.deviceId)} was added to your account, but the pairing code expired before confirmation reached it. Remove that device in Devices and start again.`;
  }
  if (outcome.status === "not_found") {
    return "The pairing request expired before it could be approved. Start again on the new device.";
  }
  return `Could not approve device: ${outcome.reason}`;
}

export function useApproveDevicePairingActions(
  dispatch: Dispatch<ApproveDevicePairingEvent>,
  onApproved: ((deviceId: string) => void) | undefined,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();

  const runInspect = useCallback(
    async (token: string) => {
      const request = Symbol("inspect-pairing");
      dispatch({ request, type: "inspect" });
      try {
        const outcome = engineClient
          ? await inspectEngineDevicePairing(engineClient, token)
          : await tearleads.devices.inspectPairing(token);
        if (outcome.status === "ready") {
          dispatch({
            candidate: outcome.candidate,
            request,
            type: "inspected",
          });
          return;
        }
        dispatch({
          message: inspectOutcomeError(outcome),
          request,
          type: "inspect-failed",
        });
      } catch (error: unknown) {
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not verify the pairing code.",
          request,
          type: "inspect-failed",
        });
      }
    },
    [dispatch, engineClient, tearleads],
  );

  const runApprove = useCallback(
    async (
      candidate: DevicePairingCandidate,
      descriptor: DeviceDescriptorDraft,
      label: string,
    ) => {
      const request = Symbol("approve-pairing");
      dispatch({ request, type: "approve" });
      try {
        const approveOptions = {
          descriptor: descriptorFromDraft(descriptor),
          label: label.trim() || null,
        };
        const outcome: ApproveDevicePairingOutcome = engineClient
          ? await approveEngineDevicePairing(
              engineClient,
              tearleads,
              candidate,
              approveOptions,
            )
          : isEnginePairingCandidate(candidate)
            ? {
                reason:
                  "The local engine closed after inspecting this pairing code. Scan the code again.",
                status: "unavailable",
              }
            : await tearleads.devices.approvePairing(candidate, approveOptions);
        if (outcome.status === "approved") {
          const { descriptorError, deviceId } = outcome;
          dispatch({ descriptorError, deviceId, request, type: "approved" });
          onApproved?.(deviceId);
          return;
        }
        if (outcome.status === "committed_not_delivered") {
          onApproved?.(outcome.deviceId);
        }
        dispatch({
          message: approveOutcomeError(outcome),
          request,
          type: "approve-failed",
        });
      } catch (error: unknown) {
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not approve device.",
          request,
          type: "approve-failed",
        });
      }
    },
    [dispatch, engineClient, onApproved, tearleads],
  );

  return { runApprove, runInspect };
}
