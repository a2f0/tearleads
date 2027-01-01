import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import { act } from "@testing-library/react";
import invariant from "invariant";
import { type ReactNode, useMemo } from "react";
import { MINI_APP_LAUNCHER } from "../../../src/mini-apps/registry";
import { MiniAppBusProvider } from "../../../src/mini-apps/shared/bus/bus";
import { sqliteDbNameForSigningFingerprint } from "../../../src/providers/db/sqliteDbName";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../../src/providers/engine/EngineProvider";
import { useIdentityEngineClient } from "../../../src/providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import { useContacts } from "../../../src/stores/contacts/ContactsProvider";
import { AppNavigationTestProvider } from "../appNavigationTestProvider";
import { createPersistedPaneStorage } from "../persistedPaneStorage";
import { createTestHostConfig, renderPane } from "./paneTestUtils";

export interface SelfContactProbeBase {
  readonly contacts: ReturnType<typeof useContacts>;
  readonly engineClient: EngineClient | null;
  readonly engineHost: EngineHostContextValue | null;
  readonly sdk: Tearleads;
}

export function useSelfContactProbeBase(): SelfContactProbeBase {
  const sdk = useTearleads();
  const engineClient = useIdentityEngineClient();
  const engineHost = useOptionalEngineHost();
  const contacts = useContacts();
  return useMemo(
    () => ({ contacts, engineClient, engineHost, sdk }),
    [contacts, engineClient, engineHost, sdk],
  );
}

export async function createContactAndAssertPersisted(
  contacts: ReturnType<typeof useContacts>,
  firstName: string,
  failureMessage = "Ordinary contact was not persisted",
): Promise<string> {
  let contactId: string | null = null;
  await act(async () => {
    contactId = await contacts.createContact({ firstName });
  });
  invariant(contactId, failureMessage);
  return contactId;
}

export async function readDocumentContainerId(
  client: EngineClient | null | undefined,
  localId: string,
): Promise<string | null> {
  if (!client) return null;
  const res = await client.dispatch({ method: "listAllDocuments" });
  if (res.kind !== "allDocuments") return null;
  return (
    res.result.documents.find((doc) => doc.localId === localId)?.containerId ??
    null
  );
}

export function renderWindowedMiniAppPane(children: ReactNode) {
  const storage = createPersistedPaneStorage();
  const hostConfig = createTestHostConfig().withOverrides(
    storage.hostOverrides(),
  );
  const view = renderPane({
    hostConfig,
    children: (
      <WindowStateProvider>
        <AppNavigationTestProvider
          defaultWindowEnabled={false}
          launcher={MINI_APP_LAUNCHER}
          mode="windowed"
        >
          <MiniAppBusProvider>{children}</MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>
    ),
  });
  return { storage, view };
}

export function resolveActiveEngineClient(
  state: {
    readonly engineClient: EngineClient | null;
    readonly engineHost: EngineHostContextValue | null;
  } | null,
): EngineClient | null {
  const engineState = state?.engineHost?.getHostSnapshot().engineState;
  return engineState?.status === "ready"
    ? engineState.client
    : (state?.engineClient ?? null);
}

export async function reopenInMemoryEngineHost(
  engineHost: EngineHostContextValue,
  fingerprint: string,
): Promise<void> {
  const dbName = sqliteDbNameForSigningFingerprint(fingerprint);
  await engineHost.close();
  await engineHost.open({
    dbName,
    key: "test",
    persistence: "memory",
    scopeKey: fingerprint,
  });
}
