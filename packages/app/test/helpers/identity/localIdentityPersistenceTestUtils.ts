import { expect } from "bun:test";
import { waitFor } from "@testing-library/react";

const LOCAL_IDENTITY_PERSIST_TIMEOUT_MS = 30_000;

export async function waitForPersistedPaneLocalIdentity(
  namespace: string,
): Promise<void> {
  const storageKey = `tearleads.local-identity-registry:${namespace}.left`;
  await waitFor(
    () => {
      expect(globalThis.localStorage.getItem(storageKey)).not.toBeNull();
    },
    { timeout: LOCAL_IDENTITY_PERSIST_TIMEOUT_MS },
  );
}

/** The storage key of the left pane's session in this namespace, if it has one. */
export function persistedPaneSessionKey(namespace: string): string | null {
  const prefix = `tearleads.local-session:${namespace}.left:`;
  return (
    Object.keys(globalThis.localStorage).find((key) =>
      key.startsWith(prefix),
    ) ?? null
  );
}

export async function waitForPersistedPaneSession(
  namespace: string,
): Promise<void> {
  await waitFor(
    () => expect(persistedPaneSessionKey(namespace)).not.toBeNull(),
    { timeout: 60_000 },
  );
}
