import type { EngineClient } from "@tearleads/client-sdk";
import { useEngineDeferredEnrollmentRetry } from "./useEngineDeferredEnrollmentRetry";
import { useEngineDocumentAttributionVoids } from "./useEngineDocumentAttributionVoids";
import { useEngineKeyRotation } from "./useEngineKeyRotation";
import { useEngineSessionRenewal } from "./useEngineSessionRenewal";
import { useEngineSessionRoot } from "./useEngineSessionRoot";
import { useUnknownDeviceNotice } from "./useUnknownDeviceNotice";

/** Mounts the engine-backed session, root, key-rotation, enrollment, and attribution bindings. */
export function useEngineAuthBindings(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  useEngineSessionRenewal(activeEngineClient, apiBaseUrl);
  useEngineSessionRoot(activeEngineClient, apiBaseUrl);
  useEngineKeyRotation(activeEngineClient, apiBaseUrl);
  useEngineDeferredEnrollmentRetry(activeEngineClient, apiBaseUrl);
  useUnknownDeviceNotice(activeEngineClient, apiBaseUrl);
  useEngineDocumentAttributionVoids(activeEngineClient);
}
