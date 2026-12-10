import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  executeStorageBootReset,
  type StorageBootRecoveryState,
  transitionStorageBootRecoveryState,
} from "./storageBootRecoveryState";
import type { StoragePinStore } from "./tearleadsEnginePlugin";

export interface StorageBootRecoveryProps {
  readonly message: string;
  readonly onReset: () => Promise<void>;
  readonly onRetry: () => void;
}

export function StorageBootRecovery({
  message,
  onReset,
  onRetry,
}: StorageBootRecoveryProps) {
  const [state, setState] = useState<StorageBootRecoveryState>({
    status: "error",
  });

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        margin: "0 auto",
        maxWidth: "30rem",
        padding: "2rem 1.25rem",
      }}
    >
      <h1 style={{ fontSize: "1.25rem", marginBottom: "0.75rem" }}>
        Storage Unavailable
      </h1>
      <p style={{ lineHeight: 1.5, marginBottom: "1.25rem" }}>{message}</p>
      {state.status === "confirming-reset" ? (
        <section>
          <p style={{ lineHeight: 1.5, marginBottom: "1rem" }}>
            This permanently deletes your encrypted local database and cached
            files on this device. Retry first if this followed an app update.
          </p>
          <div style={{ display: "flex", gap: "0.75rem" }}>
            <button
              onClick={() => {
                setState((prev) =>
                  transitionStorageBootRecoveryState(prev, {
                    type: "cancel-reset",
                  }),
                );
              }}
              style={{ padding: "0.625rem 1rem" }}
              type="button"
            >
              Cancel
            </button>
            <button
              onClick={() => {
                setState((prev) =>
                  transitionStorageBootRecoveryState(prev, {
                    type: "confirm-reset",
                  }),
                );
                void onReset();
              }}
              style={{ padding: "0.625rem 1rem" }}
              type="button"
            >
              Confirm Erase Local Data
            </button>
          </div>
        </section>
      ) : (
        <div style={{ display: "flex", gap: "0.75rem" }}>
          <button
            disabled={state.status === "resetting"}
            onClick={onRetry}
            style={{ padding: "0.625rem 1rem" }}
            type="button"
          >
            Retry
          </button>
          <button
            disabled={state.status === "resetting"}
            onClick={() => {
              setState((prev) =>
                transitionStorageBootRecoveryState(prev, {
                  type: "request-reset",
                }),
              );
            }}
            style={{ padding: "0.625rem 1rem" }}
            type="button"
          >
            {state.status === "resetting"
              ? "Resetting..."
              : "Reset Device Storage"}
          </button>
        </div>
      )}
    </main>
  );
}

export function renderStorageBootError(deps: {
  readonly clearLocalStorage: () => void;
  readonly clearNativeCache: () => Promise<void>;
  readonly clearSessionStorage?: () => void;
  readonly error: unknown;
  readonly pinStore: StoragePinStore;
  readonly reload: () => void;
  readonly rootElem: HTMLElement;
}): void {
  const message =
    deps.error instanceof Error && deps.error.message.length > 0
      ? deps.error.message
      : "Unable to initialize local device storage.";
  const root = createRoot(deps.rootElem);
  root.render(
    <StorageBootRecovery
      message={message}
      onReset={() =>
        executeStorageBootReset({
          clearLocalStorage: deps.clearLocalStorage,
          clearNativeCache: deps.clearNativeCache,
          clearSessionStorage: deps.clearSessionStorage,
          pinStore: deps.pinStore,
          reload: deps.reload,
        })
      }
      onRetry={deps.reload}
    />,
  );
}
