import type { EngineClient } from "@tearleads/client-sdk";
import { useEngineDeferredEnrollmentRetry } from "./useEngineDeferredEnrollmentRetry";
import { useEngineKeyRotation } from "./useEngineKeyRotation";
import { useEngineSessionRenewal } from "./useEngineSessionRenewal";
import { useEngineSessionRoot } from "./useEngineSessionRoot";

/** Mounts the engine-backed session, root, key-rotation, and enrollment bindings. */
export function useEngineAuthBindings(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  useEngineSessionRenewal(activeEngineClient, apiBaseUrl);
  useEngineSessionRoot(activeEngineClient, apiBaseUrl);
  useEngineKeyRotation(activeEngineClient, apiBaseUrl);
  useEngineDeferredEnrollmentRetry(activeEngineClient, apiBaseUrl);
}
