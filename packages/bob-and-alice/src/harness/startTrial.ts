import { startEngineTrial } from "@tearleads/client-sdk/engine-workflows";
import type { Device } from "./device";

/** Starts the free trial of an organization, the one the device shows unless named. */
export function startTrial(
  device: Device,
  organizationId = device.sdk.session.organizationId,
) {
  if (!organizationId) throw device.failure("shows no organization");
  return startEngineTrial(device.engine, organizationId, {
    apiBaseUrl: device.origin,
    tearleads: device.sdk,
  });
}
