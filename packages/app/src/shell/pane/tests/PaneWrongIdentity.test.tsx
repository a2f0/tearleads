import { afterEach, expect, test } from "bun:test";
import { listEngineDevices } from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  generatePaneKeyPairFromMenu,
  getPaneUserId,
  interact,
  openIdentityManagerForPane,
  readPaneRecoveryKey,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { restorePaneRecoveryKey } from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  createGroupAndAddPeer,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
} from "../../../../test/helpers/pane/paneTestUtils";
import { renderPersistedLifecyclePane } from "../../../../test/helpers/pane/persistedLifecyclePane";
import type { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";
import { WRONG_KEYS_GUIDANCE } from "../../../components/security-incidents/securityIncidentGuidance";
import { DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } from "../../../components/shared/DestroyKeyPackageConfirmationDialog";
import {
  exportLocalBackupViaEngineClient,
  restoreLocalBackupViaEngineClient,
} from "../../../providers/db/engineBackupStreaming";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const GROUP = "Readers";
/** By this, the advice says, the user recognizes the state. */
const ERROR_IN_ADVICE =
  "user device state does not belong to the pinned root identity";

type Storage = ReturnType<typeof createWasmPersistedPaneStorage>;
type Install = ReturnType<typeof renderLifecyclePane>;

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function pinOf(
  storage: Storage,
  userId: string,
): { key: unknown; provenance: unknown } | null {
  const [globalPin] = storage.execEngineSql(
    'SELECT "signing_key_fingerprint" AS "key", "provenance" FROM "trusted_user_identity_pins" WHERE "user_id" = ?',
    [userId],
  );
  if (globalPin) {
    const { key, provenance } = globalPin;
    return { key, provenance };
  }
  const [orgPin] = storage.execEngineSql(
    'SELECT "signing_key_fingerprint" AS "key", \'observed\' AS "provenance" FROM "organization_observed_identity_pins" WHERE "user_id" = ?',
    [userId],
  );
  if (!orgPin) return null;
  const { key, provenance } = orgPin;
  return { key, provenance };
}

function incidentsOf(storage: Storage) {
  return storage.execEngineSql(
    'SELECT "code", "operation", "object_kind", "object_id" FROM "security_incidents" ORDER BY "operation"',
  );
}

/** Leaves what an earlier version could store: keys that the server made up. */
function rememberWrongKeys(storage: Storage, userId: string): string {
  const signing = generateSigningSeedAndKeyPair().signingPublicKey;
  const encapsulation = generateKemSeedAndKeyPair().publicKey;
  storage.execEngineSql(
    `UPDATE "trusted_user_identity_pins" SET "provenance" = 'observed', "signing_public_key" = ?, "signing_key_fingerprint" = ?, "encapsulation_public_key" = ?, "encapsulation_key_fingerprint" = ? WHERE "user_id" = ?`,
    [
      bytesToBase64(signing),
      sha256(signing),
      bytesToBase64(encapsulation),
      sha256(encapsulation),
      userId,
    ],
  );
  return sha256(signing);
}

/** Opens the group and waits for its members and the field to add one. */
async function openGroup(pane: HTMLElement) {
  if (within(pane).queryAllByRole("button", { name: "Groups" }).length === 0) {
    await openOrgManager(pane);
  }
  const [groups] = within(pane).getAllByRole("button", { name: "Groups" });
  invariant(groups, "Expected the Groups button.");
  await interact(() => {
    fireEvent.click(groups);
  });
  const group = await within(pane).findByText(GROUP, undefined, {
    timeout: 20_000,
  });
  await interact(() => {
    fireEvent.click(group);
  });
  await within(pane).findByLabelText("Roster user or identity link");
}

function shownMembers(pane: HTMLElement): (string | null)[] {
  return Array.from(
    pane.querySelectorAll(".org-manager-member-row [title]"),
  ).map((element) => element.getAttribute("title"));
}

async function waitForMember(
  pane: HTMLElement,
  userId: string,
  isMember: boolean,
) {
  await waitFor(
    () => expect(shownMembers(pane).includes(userId)).toBe(isMember),
    { timeout: 20_000 },
  );
}

function shownError(pane: HTMLElement): string | undefined {
  return Array.from(pane.querySelectorAll(".mini-app-status--error"))
    .map((element) => element.textContent?.trim() ?? "")
    .find((text) => text.length > 0);
}

/** Adds `userId` to the open group. */
async function addToGroup(pane: HTMLElement, userId: string) {
  const input = within(pane).getByLabelText("Roster user or identity link");
  await interact(() => {
    fireEvent.change(input, { target: { value: userId } });
  });
  const add = within(pane).getByRole("button", { name: "Add" });
  await waitFor(() => expect(add.hasAttribute("disabled")).toBe(false), {
    timeout: 20_000,
  });
  await interact(() => {
    fireEvent.click(add);
  });
}

/** Removes the user from the open group, so that the others get a new key. */
async function leaveGroup(pane: HTMLElement) {
  await interact(() => {
    fireEvent.click(within(pane).getByTitle("Actions for You"));
  });
  const menu = document.querySelector<HTMLElement>(".menu");
  invariant(menu, "Expected the member's menu.");
  await interact(() => {
    fireEvent.click(within(menu).getByRole("button", { name: "Remove" }));
  });
}

/** Takes the entry of a device out of the list, as the advice says. */
async function removeDevice(pane: HTMLElement, deviceId: string) {
  const manager = await openIdentityManagerForPane(pane);
  fireEvent.click(within(manager).getByRole("button", { name: "Devices" }));
  const name = await within(manager).findByText(
    `Device ${deviceId.slice(0, 8)}`,
    undefined,
    { timeout: 20_000 },
  );
  const card = name.closest<HTMLElement>(".identity-manager-device-card");
  invariant(card, "Expected the device's entry.");
  await interact(() => {
    fireEvent.click(within(card).getByRole("button", { name: /Remove/u }));
  });
  await interact(() => {
    fireEvent.click(screen.getByRole("button", { name: "Remove Device" }));
  });
}

async function destroyIdentity(pane: HTMLElement) {
  const manager = await openIdentityManagerForPane(pane);
  fireEvent.click(within(manager).getByRole("button", { name: "General" }));
  fireEvent.click(
    await within(manager).findByRole("button", { name: "Destroy Key Pair" }),
  );
  const phrase = await screen.findByLabelText(
    /Type Confirm delete to continue/u,
  );
  await interact(() => {
    fireEvent.change(phrase, {
      target: { value: DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE },
    });
  });
  await interact(() => {
    fireEvent.click(
      screen.getByRole("button", { name: "Destroy Key Package" }),
    );
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {
    timeout: 20_000,
  });
}

function engineOf(install: Install) {
  const client = install.engineClient();
  invariant(client, "Expected an open engine.");
  return client;
}

async function restoreBackup(install: Install, bytes: Uint8Array) {
  try {
    await restoreLocalBackupViaEngineClient(engineOf(install), {
      source: {
        byteLength: bytes.byteLength,
        read: async (offset: number, length: number) =>
          bytes.slice(offset, offset + length),
      },
      trustDomain: "http://localhost:3001",
    });
    return "restored";
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function devicesOf(install: Install): Promise<string[]> {
  const devices = await listEngineDevices(engineOf(install), install.sdk());
  return devices.map(({ deviceId }) => deviceId);
}

async function restoreIdentity(install: Install, recoveryKey: string) {
  await restorePaneRecoveryKey(install.pane, recoveryKey);
  await waitForSinglePaneProvisioning(install.pane);
  await waitForLifecycleQuiet();
}

// The advice in the Security tab, step by step (WRONG_KEYS_GUIDANCE).
test("a device that remembers wrong keys gets out of it as the advice says", async () => {
  useTestApiAppHandlers();
  const bob = renderLifecyclePane(
    createTestHostConfig({ autoProvisionIdentity: true }),
  );
  await waitForSinglePaneProvisioning(bob.pane);
  await waitForPersonalBootstrap(1);
  const bobId = getPaneUserId(bob.pane);

  const {
    hostConfig,
    install: before,
    storage,
  } = await renderPersistedLifecyclePane("wrong-identity", 2);
  const aliceId = getPaneUserId(before.pane);
  await createGroupAndAddPeer(before.pane, GROUP, bobId);
  const recoveryKey = await readPaneRecoveryKey(before.pane);
  await waitForLifecycleQuiet();
  const right = pinOf(storage, bobId)?.key;
  invariant(typeof right === "string", "Expected Bob's remembered key.");
  const [oldEntry] = await devicesOf(before);
  invariant(oldEntry, "Expected the laptop's entry.");

  const phone = renderLifecyclePane(createTestHostConfig());
  await generatePaneKeyPairFromMenu(phone.pane);
  await restoreIdentity(phone, recoveryKey);
  const wrong = rememberWrongKeys(storage, bobId);
  await unmountLifecyclePane(before);
  await waitFor(() => expect(storage.closedEngineClients.size).toBe(1));

  // What the user sees: the change fails, and so does the renewal of the keys.
  const laptop = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(laptop.pane);
  await waitForLifecycleConnection(laptop.sdk(), 1, laptop.engineClient);
  await openGroup(laptop.pane);
  await addToGroup(laptop.pane, aliceId);
  await waitFor(
    () => expect(shownError(laptop.pane)).toContain(ERROR_IN_ADVICE),
    { timeout: 20_000 },
  );
  expect(WRONG_KEYS_GUIDANCE.description).toContain(ERROR_IN_ADVICE);
  expect(shownMembers(laptop.pane)).not.toContain(aliceId);
  expect(pinOf(storage, bobId)?.key).toBe(wrong);
  // The user's other device has a memory of its own.
  await openGroup(phone.pane);
  await addToGroup(phone.pane, aliceId);
  await waitForMember(phone.pane, aliceId, true);
  await waitForMember(laptop.pane, aliceId, true);

  // The change was recorded. The renewal is tried in the background, and the notice
  // follows its result.
  await waitFor(
    () =>
      expect(incidentsOf(storage)).toEqual(
        ["container.recipient.verify", "principal.group.rotate"].map(
          (operation) => ({
            code: "object_mismatch",
            object_id: bobId,
            object_kind: "user",
            operation,
          }),
        ),
      ),
    { timeout: 20_000 },
  );
  await waitFor(
    () => {
      const notices = Array.from(
        laptop.pane.querySelectorAll(".security-incident-pane-banner"),
      ).map((notice) => notice.textContent);
      expect(notices.join()).toContain("the Security tab says what to do");
    },
    { timeout: 20_000 },
  );
  const { bytes } = await exportLocalBackupViaEngineClient(engineOf(laptop), {
    databaseId: null,
    signingFingerprint: laptop.sdk().identity.signingFingerprint ?? "",
  });

  await destroyIdentity(laptop.pane);
  await restoreIdentity(laptop, recoveryKey);
  expect(getPaneUserId(laptop.pane)).toBe(aliceId);
  expect(pinOf(storage, bobId)?.key).toBe(right);
  expect(await restoreBackup(laptop, bytes)).toContain(
    "Backup conflicts with a trusted identity pin",
  );
  expect(pinOf(storage, bobId)?.key).toBe(right);

  expect(await devicesOf(laptop)).toHaveLength(3);
  await removeDevice(laptop.pane, oldEntry);
  await waitFor(
    async () => {
      const left = await devicesOf(laptop);
      expect(left).toHaveLength(2);
      expect(left).not.toContain(oldEntry);
    },
    { timeout: 20_000 },
  );
  await waitForLifecycleQuiet();

  // The first look at the name comes too early here. The next one is made by
  // itself, after 10 seconds at the earliest.
  await openGroup(laptop.pane);
  await waitForMember(laptop.pane, aliceId, true);
  await leaveGroup(laptop.pane);
  await waitForMember(laptop.pane, aliceId, false);
  expect(shownError(laptop.pane)).toBeUndefined();
  expect(incidentsOf(storage)).toEqual([]);

  // The other device has checked the change, and it is still signed in.
  await waitForMember(phone.pane, aliceId, false);
  expect(shownMembers(phone.pane)).toContain(bobId);
  expect(shownError(phone.pane)).toBeUndefined();
  expect(phone.sdk().session.isAuthenticated).toBe(true);
}, 240_000);
