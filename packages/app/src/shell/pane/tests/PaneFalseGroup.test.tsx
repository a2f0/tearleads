import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  interact,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createNoteInContainer,
  openExplorer,
  selectExplorerNoteByName,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { waitForPersonalBootstrap } from "../../../../test/helpers/waitForPersonalBootstrap";
import { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const TITLE = "Kept on this device";
const TEXT = `${TITLE}\nand its second line`;
const OTHER_GROUP = "66666666-6666-4666-8666-666666666666";

type Storage = ReturnType<typeof createWasmPersistedPaneStorage>;

/** Shows who is in Admins, for which the app loads the group's policy. */
async function openAdmins(pane: HTMLElement) {
  await openOrgManager(pane);
  const [groups] = within(pane).getAllByRole("button", { name: "Groups" });
  invariant(groups, "Expected the Groups button.");
  await interact(() => {
    fireEvent.click(groups);
  });
  const admins = await within(pane).findByText("Admins");
  await interact(() => {
    fireEvent.click(admins);
  });
}

function parseColumn(row: Record<string, unknown>, column: string) {
  return JSON.parse(String(row[column]));
}

/** The group that the organization's policy names as Admins. */
function adminsGroupId(storage: Storage): string {
  const [row] = storage.execEngineSql(
    'SELECT "current_payload_json" FROM "principal_policy_bundles" WHERE "principal_type" = ? AND "is_current" = 1',
    ["organization"],
  );
  invariant(row, "The app has not stored the organization's policy.");
  const { ciphertext } = parseColumn(row, "current_payload_json");
  return JSON.parse(atob(ciphertext)).adminGroupId;
}

/**
 * Leaves what an earlier version could store: a state of the group that an admin
 * of another one signed, as the newest state that this device has verified.
 */
function storeFalseState(storage: Storage, groupId: string) {
  const [row] = storage.execEngineSql(
    'SELECT * FROM "principal_policy_bundles" WHERE "principal_id" = ? AND "is_current" = 1',
    [groupId],
  );
  invariant(row, "The app has not stored the group's policy.");
  const state = parseColumn(row, "current_state_json");
  const version = state.version + 1;
  const stateHash = "f".repeat(64);
  const falseState = {
    ...state,
    externalAuthority: {
      keyEpoch: 1,
      keyFingerprint: "d".repeat(64),
      principalId: OTHER_GROUP,
      principalType: "group",
      stateHash: "e".repeat(64),
      version: 1,
    },
    stateHash,
    version,
  };
  const previous = [
    ...parseColumn(row, "previous_states_json"),
    {
      grants: parseColumn(row, "current_grants_json"),
      projection: parseColumn(row, "current_projection_json"),
      state,
    },
  ];
  storage.execEngineSql(
    'UPDATE "principal_policy_bundles" SET "state_hash" = ?, "current_state_json" = ?, "previous_states_json" = ? WHERE "principal_id" = ? AND "is_current" = 1',
    [stateHash, JSON.stringify(falseState), JSON.stringify(previous), groupId],
  );
  storage.execEngineSql(
    'UPDATE "principal_policy_checkpoints" SET "version" = ?, "state_hash" = ? WHERE "principal_id" = ?',
    [version, stateHash, groupId],
  );
}

// The guidance for this incident tells the user to copy their notes somewhere
// else before they set up the device again, so that has to work.
test("a note in a folder of a refused group opens, and its text can be copied", async () => {
  useTestApiAppHandlers();
  const storage = createWasmPersistedPaneStorage();
  const namespace = `false-group-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: namespace,
  }).withOverrides(storage.hostOverrides());

  const first = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(first.pane);
  await waitForPersonalBootstrap(1);
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient);
  await waitForPersistedPaneLocalIdentity(namespace);
  await openExplorer(first.pane);
  await createNoteInContainer(first.pane, "/", TEXT);
  await openAdmins(first.pane);
  await waitForLifecycleQuiet();
  const groupId = adminsGroupId(storage);
  storeFalseState(storage, groupId);
  await unmountLifecyclePane(first);
  await waitFor(() => expect(storage.closedEngineClients.size).toBe(1));

  const second = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(second.pane);
  await waitForLifecycleConnection(second.sdk(), 1, second.engineClient);
  await openAdmins(second.pane);
  const reported = () =>
    storage.execEngineSql(
      'SELECT "code", "object_id" FROM "security_incidents" WHERE "operation" = ?',
      ["group.accepted"],
    );
  await waitFor(
    () =>
      expect(reported()).toEqual([
        { code: "unauthorized", object_id: groupId },
      ]),
    { timeout: 20_000 },
  );

  await openExplorer(second.pane);
  await selectContainerAndWaitForItemTable(second.pane, "/");
  await selectExplorerNoteByName(second.pane, TITLE);
  await waitForSelectedNoteText(second.pane, TEXT, "The note did not open.");
  const editor = within(second.pane).getByRole("textbox", {
    name: /Notes editor/u,
  });
  invariant(editor instanceof HTMLTextAreaElement, "Expected a text area.");
  expect(editor.disabled).toBe(false);
  editor.select();
  expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
    TEXT,
  );
  // Nothing in the app keeps the browser from copying the selection.
  expect(fireEvent.copy(editor)).toBe(true);
  expect(reported()).toHaveLength(1);
  await unmountLifecyclePane(second);
}, 90_000);
