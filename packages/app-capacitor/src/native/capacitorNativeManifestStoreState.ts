import type { LocalKeyringManifestStore } from "@tearleads/client-sdk";

export type LegacyManifestBackingState =
  | { readonly status: "unopened" }
  | { readonly status: "unavailable" }
  | {
      readonly status: "open";
      readonly store: LocalKeyringManifestStore;
    }
  | { readonly status: "closed" };

export type LegacyManifestBackingEvent =
  | { readonly type: "mark-unavailable" }
  | {
      readonly store: LocalKeyringManifestStore;
      readonly type: "open";
    }
  | { readonly type: "close" };

export interface LegacyManifestBackingTransition {
  readonly closeStore: LocalKeyringManifestStore | null;
  readonly state: LegacyManifestBackingState;
}

export const INITIAL_LEGACY_MANIFEST_BACKING_STATE: LegacyManifestBackingState =
  {
    status: "unopened",
  };

/**
 * Explicit lifecycle state machine for the lazily opened legacy WebView
 * manifest store. Once `closed`, the backing never re-opens so an in-flight
 * native call resuming after `close()` cannot leak a new IndexedDB connection.
 */
export function transitionLegacyManifestBackingState(
  state: LegacyManifestBackingState,
  event: LegacyManifestBackingEvent,
): LegacyManifestBackingTransition {
  switch (event.type) {
    case "close":
      return {
        closeStore: state.status === "open" ? state.store : null,
        state: { status: "closed" },
      };
    case "mark-unavailable":
      if (state.status !== "unopened") {
        return { closeStore: null, state };
      }
      return { closeStore: null, state: { status: "unavailable" } };
    case "open":
      if (state.status !== "unopened") {
        // Closed or already open: refuse to adopt a late store and let caller close it.
        return { closeStore: event.store, state };
      }
      return {
        closeStore: null,
        state: { status: "open", store: event.store },
      };
  }
}
