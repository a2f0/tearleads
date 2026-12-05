import type { UserDeviceDescriptor } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { detectDeviceDescriptor } from "../../host/deviceDescriptor";
import { useOptionalAppHostConfig } from "./AppHostConfigProvider";

/** Detects what this install is, from its shell's build target and browser. */
export function useDetectDeviceDescriptor(): () => Promise<UserDeviceDescriptor> {
  const target = useOptionalAppHostConfig()?.buildInfo?.target;
  return useCallback(() => detectDeviceDescriptor(target), [target]);
}
