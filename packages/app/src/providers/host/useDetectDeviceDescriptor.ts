import type { UserDeviceDescriptor } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { detectDeviceDescriptor } from "../../host/deviceDescriptor";
import { useAppHostConfig } from "./AppHostConfigProvider";

/**
 * Detects what this install is, from its shell's build target and browser.
 * Requires the host config: without it every native shell would report "web".
 */
export function useDetectDeviceDescriptor(): () => Promise<UserDeviceDescriptor> {
  const target = useAppHostConfig().buildInfo?.target;
  return useCallback(() => detectDeviceDescriptor(target), [target]);
}
