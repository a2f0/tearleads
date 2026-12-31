import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineAuthActions from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
  RECOVERY_KEY_BACKUP_AGREEMENT_LABEL,
  sealedAccountNamingRecord as sealedAccountNaming,
} from "../../test/helpers/identity/accountNamePrompt";
import { openIdentityManagerFromPane } from "../../test/helpers/identity/identityPaneTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
} from "../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  clickPaneAppMenuItem,
  createSharedMemoryLocalKeyringFactory,
  createTestHostConfig,
  getPaneStatusText,
  openContacts,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../test/helpers/persistedPaneStorage";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "a generated identity registers only once named, as that person's org, contact, and roster entry",
  async () => {
    useTestApiAppHandlers();
    const { sdk, view } = renderLifecyclePane(
      createTestHostConfig({
        autoProvisionIdentity: true,
        promptAccountName: true,
      }),
    );
    const manager = await openIdentityManagerFromPane(view);
    await chooseNewIdentity(manager);
    using register = spyOn(engineAuthActions, "registerViaEngine");

    // Naming precedes derivation as well as registration.
    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
    expect(sdk().identity.signingKeyPair).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(getPaneStatusText(view)).toMatch(/userId:\s*none/);

    // Identity Manager stays open behind the gate and carries the prompt.
    await answerAccountNamePrompt(manager);
    // The created identity then waits for its recovery key to be backed up,
    // and registers only once the user agrees that it is.
    await within(manager).findAllByLabelText(
      RECOVERY_KEY_BACKUP_AGREEMENT_LABEL,
      {},
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(sdk().identity.signingKeyPair).not.toBeNull();
    await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
    expect(register).not.toHaveBeenCalled();
    await confirmRecoveryKeyBackup(manager);
    await waitFor(
      () => {
        expect(getPaneStatusText(view)).not.toMatch(/userId:\s*none/);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[3]).toMatchObject({
      organizationProfileName: "Bob's Org",
      rosterProfileNickname: "Bob",
    });

    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    const contactsWindow = await openContacts(view);
    await waitFor(
      () => {
        expect(
          within(contactsWindow).getAllByRole("button", { name: "Bob" }),
        ).toHaveLength(1);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(
      within(contactsWindow).queryByRole("button", { name: "You" }),
    ).toBeNull();

    // The roster lists the account under its name, not "You".
    fireEvent.contextMenu(view.getByRole("application"), {
      clientX: 120,
      clientY: 120,
    });
    clickPaneAppMenuItem(view, "Org Manager");
    const roster = await view.findByRole(
      "table",
      { name: "Roster" },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(
      await within(roster).findByRole(
        "button",
        { name: "Actions for Bob" },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      ),
    ).toBeTruthy();
    expect(within(roster).queryByText("You")).toBeNull();
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
);

test(
  "the prompt and a name given offline both survive restarts until the name is saved",
  async () => {
    useTestApiAppHandlers();
    const namespace = `test-account-name-${crypto.randomUUID()}`;
    const storage = createPersistedPaneStorage();
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
      localIdentityNamespace: namespace,
      promptAccountName: true,
    }).withOverrides(storage.hostOverrides());

    // Closing the name form leaves the device keyless.
    const firstRegister = spyOn(engineAuthActions, "registerViaEngine");
    try {
      const first = renderLifecyclePane(hostConfig);
      await chooseNewIdentity(await openIdentityManagerFromPane(first.view));
      expect(sealedAccountNaming(namespace)).toBeNull();
      expect(first.sdk().identity.signingKeyPair).toBeNull();
      await within(first.view.container).findByRole(
        "textbox",
        { name: "What should we call you?" },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(firstRegister).not.toHaveBeenCalled();
      await unmountLifecyclePane(first);
    } finally {
      firstRegister.mockRestore();
    }

    // The restarted identity asks again, and its answer fails to register.
    const request = Promise.withResolvers<never>();
    const offline = spyOn(
      engineAuthActions,
      "registerViaEngine",
    ).mockReturnValue(request.promise);
    try {
      const second = renderLifecyclePane(hostConfig);
      const awaitingRecord = sealedAccountNaming(namespace);
      const manager = await openIdentityManagerFromPane(second.view);
      await chooseNewIdentity(manager);
      await answerAccountNamePrompt(
        manager,
        "Bob",
        PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
      );
      await confirmRecoveryKeyBackup(manager, PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      await waitForPersistedPaneLocalIdentity(namespace);
      await waitFor(
        () => {
          expect(offline).toHaveBeenCalledTimes(1);
          expect(sealedAccountNaming(namespace)).not.toBe(awaitingRecord);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_ASYNC_TEST_TIMEOUT_MS);
      request.reject(new TypeError("Failed to fetch"));
      await waitFor(() => {
        expect(second.view.container.textContent).toContain(
          "Failed to auto-register identity",
        );
      });
      expect(offline).toHaveBeenCalledTimes(1);
      await unmountLifecyclePane(second);
    } finally {
      offline.mockRestore();
    }

    // Back online after another restart: registers under the given name
    // without asking again, names the account's self contact, and only then
    // drops the sealed record.
    const register = spyOn(engineAuthActions, "registerViaEngine");
    try {
      const third = renderLifecyclePane(hostConfig);
      await waitFor(
        () => {
          expect(getPaneStatusText(third.view)).not.toMatch(/userId:\s*none/);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(register.mock.calls[0]?.[3]).toMatchObject({
        organizationProfileName: "Bob's Org",
        rosterProfileNickname: "Bob",
      });
      expect(
        within(third.view.container).queryByRole("textbox", {
          name: "What should we call you?",
        }),
      ).toBeNull();
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      const contactsWindow = await openContacts(third.view);
      await waitFor(
        () => {
          expect(
            within(contactsWindow).getAllByRole("button", { name: "Bob" }),
          ).toHaveLength(1);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitFor(() => expect(sealedAccountNaming(namespace)).toBeNull(), {
        timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
      });
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      await unmountLifecyclePane(third);
    } finally {
      register.mockRestore();
    }

    // The saved nickname is still there after a restart, nothing asks again,
    // and nothing re-registers.
    using reRegister = spyOn(engineAuthActions, "registerViaEngine");
    const fourth = renderLifecyclePane(hostConfig);
    await waitFor(
      () => {
        expect(getPaneStatusText(fourth.view)).not.toMatch(/userId:\s*none/);
      },
      { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
    );
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    const reloadedContacts = await openContacts(fourth.view);
    await waitFor(
      () => {
        expect(
          within(reloadedContacts).getAllByRole("button", { name: "Bob" }),
        ).toHaveLength(1);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(sealedAccountNaming(namespace)).toBeNull();
    expect(reRegister).not.toHaveBeenCalled();
    await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
    fourth.view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 5,
);
