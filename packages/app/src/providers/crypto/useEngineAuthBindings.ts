import type { EngineClient } from "@tearleads/client-sdk";
import { useEngineDocumentAttributionVoids } from "./useEngineDocumentAttributionVoids";
import { useEngineSessionRenewal } from "./useEngineSessionRenewal";
import { useEngineSessionRoot } from "./useEngineSessionRoot";

/** Mounts the engine-backed session, root, and attribution bindings. */
export function useEngineAuthBindings(
  activeEngineClient: EngineClient | null,
  apiBaseUrl: string,
): void {
  useEngineSessionRenewal(activeEngineClient, apiBaseUrl);
  useEngineSessionRoot(activeEngineClient, apiBaseUrl);
  useEngineDocumentAttributionVoids(activeEngineClient);
}
