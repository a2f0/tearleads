import { isDocumentsAuthorityCurrent } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import type {
  EngineClient,
  LocalProjectionView,
  Tearleads,
} from "@tearleads/client-sdk";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import { loadCurrentSelfContactIdentityFromEngine } from "./currentSelfContactIdentity";
import type { SelfContactIdentitySource } from "./currentSelfContactIdentityState";
import { subscribeToSelfContactIdentityDiscovery } from "./selfContactIdentityDiscovery";

/** `authority` is the documents authority generation the caller rendered
 * under; the source refuses once it changes, including after A -> B -> A. */
export function createSelfContactIdentitySource(
  sdk: Tearleads,
  view: Pick<LocalProjectionView, "getSnapshot" | "subscribe">,
  authority: number,
  engineClient: EngineClient | null = null,
  isEngineCurrent?: (() => boolean) | undefined,
): SelfContactIdentitySource {
  const runtime = sdk.documents.workflowRuntime(null);
  const fingerprint = runtime.crypto.signingFingerprint ?? "";
  // Without signing keys (e.g., destroyed keys) there is no Me to protect.
  // Key arrival changes the authority generation, so the caller replaces this
  // source rather than reviving it.
  const availability: SelfContactIdentitySource["availability"] = !engineClient
    ? "unavailable"
    : fingerprint.trim()
      ? "available"
      : "absent";
  return {
    availability,
    isCurrent: () =>
      availability !== "unavailable" &&
      isDocumentsAuthorityCurrent(sdk, authority) &&
      (isEngineCurrent?.() ?? true),
    load: () => {
      if (!engineClient) {
        return Promise.reject(new Error("Engine client unavailable"));
      }
      return loadCurrentSelfContactIdentityFromEngine(
        engineClient,
        fingerprint,
      );
    },
    subscribe: (listener) => {
      let active = true;
      const notify = () => {
        if (active) listener();
      };
      const stopDiscovery = subscribeToSelfContactIdentityDiscovery(
        view,
        notify,
      );
      const stopEngine = engineClient
        ? subscribeEngineSliceUpdates(engineClient, "contacts", notify)
        : null;
      return () => {
        active = false;
        stopDiscovery();
        stopEngine?.();
      };
    },
  };
}
