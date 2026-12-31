import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import { act, waitFor } from "@testing-library/react";
import invariant from "invariant";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { useExplorerModel } from "../../../mini-apps/explorer/hooks/useExplorerModel";
import { MINI_APP_LAUNCHER } from "../../../mini-apps/registry";
import { MiniAppBusProvider } from "../../../mini-apps/shared/bus/bus";
import { sqliteDbNameForSigningFingerprint } from "../../../providers/db/sqliteDbName";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../../providers/engine/EngineProvider";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import {
  ContactsProvider,
  useContacts,
} from "../../../stores/contacts/ContactsProvider";
import { getSelfContactLocalId } from "../../../stores/contacts/selfContact";
import {
  ExplorerProvider,
  useExplorer,
} from "../../../stores/explorer/ExplorerProvider";

const WAIT_OPTIONS = { timeout: PANE_ASYNC_TEST_TIMEOUT_MS };
afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type Capture = {
  contacts: ReturnType<typeof useContacts>;
  engineClient: EngineClient | null;
  engineHost: EngineHostContextValue | null;
  model: ReturnType<typeof useExplorerModel>;
  sdk: Tearleads;
};

async function readDocumentContainerId(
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

function captureExplorerModel() {
  const storage = createPersistedPaneStorage();
  const hostConfig = createTestHostConfig().withOverrides(
    storage.hostOverrides(),
  );
  const captured: { current: Capture | null } = { current: null };
  function Probe() {
    const sdk = useTearleads();
    const engineClient = useIdentityEngineClient();
    const engineHost = useOptionalEngineHost();
    const contacts = useContacts();
    const appData = useTearleadsRuntime();
    const explorer = useExplorer();
    const [sidebar, setSidebar] = useState<ReactNode>(null);
    const model = useExplorerModel(appData, explorer, setSidebar, false, null);
    useLayoutEffect(() => {
      captured.current = { contacts, engineClient, engineHost, model, sdk };
    }, [contacts, engineClient, engineHost, model, sdk]);
    return <section aria-label="Identity Explorer probe">{sidebar}</section>;
  }
  const view = renderPane({
    hostConfig,
    children: (
      <WindowStateProvider>
        <AppNavigationTestProvider
          defaultWindowEnabled={false}
          launcher={MINI_APP_LAUNCHER}
          mode="windowed"
        >
          <MiniAppBusProvider>
            <ExplorerProvider showBuiltInSystemContainers>
              <ContactsProvider>
                <Probe />
              </ContactsProvider>
            </ExplorerProvider>
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>
    ),
  });
  const activeClient = () => {
    const state = captured.current?.engineHost?.getHostSnapshot().engineState;
    return state?.status === "ready"
      ? state.client
      : captured.current?.engineClient;
  };
  return {
    activeClient,
    storage,
    view,
    current: () => {
      invariant(captured.current, "Explorer model was not committed");
      return captured.current;
    },
  };
}

function observeEngineDocumentEffects(client: EngineClient) {
  const calls: Array<{ kind: "move" | "purge"; id: string }> = [];
  const originalDispatch = client.dispatch.bind(client);
  const observer = spyOn(client, "dispatch").mockImplementation((command) => {
    if (command.method === "relinkDocument" && command.params.localId) {
      calls.push({ kind: "move", id: command.params.localId });
    } else if (
      command.method === "deleteDocument" ||
      command.method === "purgeDocument"
    ) {
      calls.push({ kind: "purge", id: command.localId });
    }
    return originalDispatch(command);
  });
  return { calls, restore: () => observer.mockRestore() };
}

// Actual providers/model and call-through Rust engine effects, not a supplied
// identity port. Replacement coverage is same-database A-B-A, not an account switch.
test(
  "Explorer retains an ordinary delete across an unrelated document save",
  async () => {
    const { activeClient, view, current } = captureExplorerModel();
    await generateIdentityAndWaitForDb(view);
    await waitFor(() => {
      expect(current().model.explorer.ready).toBe(true);
      expect(current().contacts.ready).toBe(true);
      expect(current().engineClient).not.toBeNull();
    }, WAIT_OPTIONS);
    const engineClient = current().engineClient;
    invariant(engineClient, "EngineClient is missing");
    const effects = observeEngineDocumentEffects(engineClient);
    try {
      const ids: string[] = [];
      await act(async () => {
        for (const firstName of ["Target", "Unrelated"]) {
          const id = await current().contacts.createContact({ firstName });
          invariant(id, "Ordinary contact was not persisted");
          ids.push(id);
        }
      });
      const [id, otherId] = ids;
      invariant(id && otherId, "Missing ordinary contact IDs");
      const sourceContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      invariant(sourceContainerId, "Ordinary contact has no placement");
      // Keep destination provisioning outside this identity-refresh regression:
      // the retained action must already know the existing Trash node.
      await act(async () => {
        expect(
          await current().model.explorer.ensureTrashContainer(),
        ).not.toBeNull();
      });
      await waitFor(() => {
        const { explorer } = current().model;
        expect(
          explorer.nodes.some(
            (node) =>
              node.systemSlot != null &&
              node.systemSlot === explorer.trashSystemSlot,
          ),
        ).toBe(true);
      }, WAIT_OPTIONS);
      act(() =>
        current().model.selectDocumentProjection(id, sourceContainerId),
      );
      const retained = await waitFor(() => {
        const model = current().model;
        expect(model.selection.selectedDocument?.id).toBe(id);
        expect(model.canDeleteSelectedDocument).toBe(true);
        return model.deleteDocument;
      }, WAIT_OPTIONS);
      await act(async () => {
        await current().contacts.updateContact(otherId, {
          nickname: "Unrelated content save",
        });
      });
      await act(async () => {
        await retained(id, sourceContainerId);
      });
      expect(effects.calls).toEqual([{ kind: "move", id }]);
      const afterContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      invariant(afterContainerId, "Moved contact lost its durable record");
      expect(afterContainerId).not.toBe(sourceContainerId);
      expect(
        current().model.explorer.nodes.find(
          (node) => node.id === afterContainerId,
        )?.systemSlot,
      ).toBe(current().model.explorer.trashSystemSlot);
      expect(await readDocumentContainerId(activeClient(), otherId)).toBe(
        sourceContainerId,
      );
    } finally {
      effects.restore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test.each(["move", "purge"] as const)(
  "Explorer model retires a retained %s callback after database A-B-A",
  async (kind) => {
    const { activeClient, view, current } = captureExplorerModel();
    await generateIdentityAndWaitForDb(view);
    const sdk = current().sdk;
    const fingerprint = sdk.identity.signingFingerprint ?? "";
    const selfId = getSelfContactLocalId(fingerprint);
    await waitFor(() => {
      expect(current().model.explorer.ready).toBe(true);
      expect(current().contacts.ready).toBe(true);
      expect(current().engineClient).not.toBeNull();
      expect(
        current().contacts.entries.some((entry) => entry.id === selfId),
      ).toBe(true);
    }, WAIT_OPTIONS);
    const initialClient = current().engineClient;
    invariant(initialClient, "EngineClient is missing");
    let effects = observeEngineDocumentEffects(initialClient);
    try {
      const contactsContainerId = await readDocumentContainerId(
        activeClient(),
        selfId,
      );
      invariant(contactsContainerId, "Canonical Me has no persisted placement");
      const created: { id: string | null } = { id: null };
      await act(async () => {
        created.id = await current().contacts.createContact({
          firstName: "Ordinary",
        });
      });
      invariant(created.id, "Ordinary contact was not persisted");
      const id = created.id;
      act(() =>
        current().model.selectDocumentProjection(id, contactsContainerId),
      );
      await waitFor(() => {
        expect(current().model.selection.selectedDocument?.id).toBe(id);
        expect(current().model.canDeleteSelectedDocument).toBe(true);
      }, WAIT_OPTIONS);
      await act(async () => {
        await current().model.deleteDocument(selfId, contactsContainerId);
      });
      expect(effects.calls).toEqual([]);
      expect(await readDocumentContainerId(activeClient(), selfId)).toBe(
        contactsContainerId,
      );
      if (kind === "purge") {
        await act(async () => {
          await current().model.deleteDocument(id, contactsContainerId);
        });
        expect(effects.calls).toEqual([{ kind: "move", id }]);
        effects.calls.length = 0;
      }
      const sourceContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      invariant(
        sourceContainerId,
        "Ordinary contact has no persisted placement",
      );
      act(() =>
        current().model.selectDocumentProjection(id, sourceContainerId),
      );
      const captureEnabledAction = () => {
        const model = current().model;
        expect(model.selection.selectedDocument?.id).toBe(id);
        expect(
          kind === "move"
            ? model.canDeleteSelectedDocument
            : model.canPurgeSelectedDocument,
        ).toBe(true);
        return kind === "move" ? model.deleteDocument : model.purgeDocument;
      };
      const retained = await waitFor(captureEnabledAction, WAIT_OPTIONS);
      const engineHost = current().engineHost;
      invariant(engineHost, "EngineHost is missing");
      const dbName = sqliteDbNameForSigningFingerprint(fingerprint);
      await act(async () => {
        await engineHost.close();
        await engineHost.open({
          dbName,
          key: "test",
          persistence: "memory",
          scopeKey: fingerprint,
        });
        await retained(id, sourceContainerId);
      });
      expect(effects.calls).toEqual([]);
      expect(await readDocumentContainerId(activeClient(), id)).toBe(
        sourceContainerId,
      );
      await waitFor(() => {
        expect(current().model.explorer.ready).toBe(true);
        expect(current().engineClient).not.toBeNull();
        expect(current().engineClient).not.toBe(initialClient);
      }, WAIT_OPTIONS);
      const reopenedClient = current().engineClient;
      invariant(reopenedClient, "Reopened EngineClient is missing");
      effects.restore();
      effects = observeEngineDocumentEffects(reopenedClient);
      act(() =>
        current().model.selectDocumentProjection(id, sourceContainerId),
      );
      const fresh = await waitFor(captureEnabledAction, WAIT_OPTIONS);
      await act(async () => {
        await fresh(id, sourceContainerId);
      });
      expect(effects.calls).toEqual([{ kind, id }]);
      const afterContainerId = await readDocumentContainerId(
        activeClient(),
        id,
      );
      if (kind === "move") {
        invariant(afterContainerId, "Moved contact lost its durable record");
        expect(afterContainerId).not.toBe(sourceContainerId);
        const target = current().model.explorer.nodes.find(
          (node) => node.id === afterContainerId,
        );
        expect(target?.systemSlot).toBe(
          current().model.explorer.trashSystemSlot,
        );
      } else {
        expect(afterContainerId).toBeNull();
      }
      expect(
        await readDocumentContainerId(activeClient(), selfId),
      ).not.toBeNull();
    } finally {
      effects.restore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
