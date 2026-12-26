import { afterEach, expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/react";
import { openIdentityManagerForPane } from "../../test/helpers/dual-pane/dualPaneCore";
import { restorePaneRecoveryKey } from "../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { execSqlInTestEngineNamespace } from "../../test/helpers/inMemoryEngineClientFactory";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../test/helpers/msw/server";
import {
  expectNoLateLifecycleRequests,
  renderLifecyclePane,
  setLifecycleNetworkMode,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
  waitForLifecycleSettled,
} from "../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/paneTestUtils";
import {
  deviceCards,
  expectNotes,
  installConfig,
  openDevices,
  pairInstall,
  removeOtherDevice,
  sentSince,
  signedIn,
  storedDevice,
  TIMEOUT,
  waitForCreatedAccount,
  writeNote,
} from "../../test/helpers/removedInstallKit";
import { DEVICE_REMOVED_MESSAGE } from "./autoAuthentication";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const SENT_NOTE = "Sent before the removal";
const UNSENT_NOTE = "Not sent yet at the removal";
const SIGNED_OUT_NOTE = "Written while signed out";
const LATER_NOTE = "Written elsewhere after the recovery";

/** The private keys of the device, read from the database of a closed install. */
function expectStoredPrivateKeys(namespace: string | undefined): void {
  if (!namespace) throw new Error("Expected an install with a namespace.");
  const rows = execSqlInTestEngineNamespace(
    namespace,
    `SELECT "status", length("signing_private_key") > 0 AS "signs",
            length("encapsulation_secret_key") > 0 AS "decrypts"
     FROM "user_device_enrollments"`,
  );
  expect(rows).toEqual([{ decrypts: 1, signs: 1, status: "enrolled" }]);
}

const CASES: ReadonlyArray<readonly ["created" | "paired", boolean]> = [
  ["created", false],
  ["paired", true],
];

for (const [removed, reload] of CASES) {
  test(
    `a removed install that ${removed === "created" ? "created" : "was paired with"} the account comes back as one new device with its recovery key${reload ? " after a reload" : ""}`,
    async () => {
      useTestApiAppHandlers();
      const configs = {
        created: installConfig("created", reload && removed === "created", {
          promptAccountName: false,
          reopenable: removed === "created",
        }),
        paired: installConfig("paired", reload && removed === "paired", {
          reopenable: removed === "paired",
        }),
      };
      const created = renderLifecyclePane(configs.created);
      const seedPhrase = await waitForCreatedAccount(created);
      const paired = renderLifecyclePane(configs.paired);
      await pairInstall(paired, created);
      const other = removed === "created" ? paired : created;
      let install = removed === "created" ? created : paired;
      const { userId } = other.sdk().session.snapshot;
      const device = await storedDevice(install);
      expect(device?.status).toBe("enrolled");
      const { seedPhrase: storedPhrase } = install.sdk().identity.snapshot;

      await writeNote(install, SENT_NOTE);
      await waitForLifecycleSettled();
      await setLifecycleNetworkMode(install.pane, true);
      await writeNote(install, UNSENT_NOTE);
      await removeOtherDevice(other);
      await waitForLifecycleSettled();
      expect(signedIn(install)).toBe(true);
      await setLifecycleNetworkMode(install.pane, false);
      await waitFor(() => expect(signedIn(install)).toBe(false), TIMEOUT);
      const identityManager = await openIdentityManagerForPane(install.pane);
      await within(identityManager).findByText(
        DEVICE_REMOVED_MESSAGE,
        {},
        TIMEOUT,
      );
      await waitForLifecycleQuiet();
      const reasonsShown = within(identityManager).queryAllByText(
        DEVICE_REMOVED_MESSAGE,
      ).length;
      if (reload) {
        await unmountLifecyclePane(install);
        expectStoredPrivateKeys(configs[removed].localIdentityNamespace);
        install = renderLifecyclePane(configs[removed]);
        await waitFor(
          () => expect(install.engineClient()).not.toBeNull(),
          TIMEOUT,
        );
        await waitForLifecycleQuiet();
      }

      // The server's word alone costs the install its sign-in and nothing else.
      expect(await storedDevice(install)).toEqual(device);
      expect(install.sdk().identity.snapshot.seedPhrase).toBe(storedPhrase);
      await writeNote(install, SIGNED_OUT_NOTE);
      const ownNotes = [SENT_NOTE, UNSENT_NOTE, SIGNED_OUT_NOTE];
      await expectNotes(install, ownNotes);

      const phraseAt = listProxiedApiRequests().length;
      await restorePaneRecoveryKey(install.pane, seedPhrase);
      await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
      await waitForLifecycleQuiet();
      await expectNoLateLifecycleRequests();

      expect(signedIn(install)).toBe(true);
      expect(install.sdk().session.snapshot.userId).toBe(userId);
      // Only the account's first install ever registered.
      expect(sentSince(0, "POST", "/auth/register")).toHaveLength(1);
      expect(sentSince(phraseAt, "PUT", "/auth/device-state")).toHaveLength(1);
      expect((await storedDevice(install))?.status).toBe("enrolled");
      expect((await storedDevice(install))?.deviceId).not.toBe(
        device?.deviceId,
      );
      // The other device and this one: neither the removed one nor a third.
      const devices = await openDevices(install);
      await waitFor(
        () => expect(deviceCards(devices)).toHaveLength(2),
        TIMEOUT,
      );
      // What it had not sent arrives, and so does what others write from now on.
      await expectNotes(other, ownNotes);
      await writeNote(other, LATER_NOTE);
      await expectNotes(install, [...ownNotes, LATER_NOTE]);
      // Before the recovery, the page had said why without a click on Login.
      expect(reasonsShown).toBe(1);
    },
    PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
  );
}
