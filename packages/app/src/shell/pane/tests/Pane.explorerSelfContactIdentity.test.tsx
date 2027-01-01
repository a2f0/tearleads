import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act, waitFor } from "@testing-library/react";
import invariant from "invariant";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  createContactAndAssertPersisted,
  readDocumentContainerId,
  renderWindowedMiniAppPane,
  reopenInMemoryEngineHost,
  resolveActiveEngineClient,
  type SelfContactProbeBase,
  useSelfContactProbeBase,
} from "../../../../test/helpers/pane/paneSelfContactHarness";
import {
  cleanupPaneTestEnvironment,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { useExplorerModel } from "../../../mini-apps/explorer/hooks/useExplorerModel";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { ContactsProvider } from "../../../stores/contacts/ContactsProvider";
import { getSelfContactLocalId } from "../../../stores/contacts/selfContact";
import {
  ExplorerProvider,
  useExplorer,
} from "../../../stores/explorer/ExplorerProvider";

const WAIT_OPTIONS = { timeout: PANE_ASYNC_TEST_TIMEOUT_MS };
afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type Capture = SelfContactProbeBase & {
  model: ReturnType<typeof useExplorerModel>;
};

function captureExplorerModel() {
  const captured: { current: Capture | null } = { current: null };
  function Probe() {
    const base = useSelfContactProbeBase();
    const appData = useTearleadsRuntime();
    const explorer = useExplorer();
    const [sidebar, setSidebar] = useState<ReactNode>(null);
    const model = useExplorerModel(appData, explorer, setSidebar, false, null);
    useLayoutEffect(() => {
      captured.current = { ...base, model };
    }, [base, model]);
    return <section aria-label="Identity Explorer probe">{sidebar}</section>;
  }
  const { storage, view } = renderWindowedMiniAppPane(
    <ExplorerProvider showBuiltInSystemContainers>
      <ContactsProvider>
        <Probe />
      </ContactsProvider>
    </ExplorerProvider>,
  );
  return {
    activeClient: () => resolveActiveEngineClient(captured.current),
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
      const id = await createContactAndAssertPersisted(
        current().contacts,
        "Ordinary",
      );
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
      await act(async () => {
        await reopenInMemoryEngineHost(engineHost, fingerprint);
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
