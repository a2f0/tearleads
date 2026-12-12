import { expect, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  accountNode,
  contactsSpec,
  localNode,
  systemNode,
  unnamedAccountNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import { ensureSystemBootstrapContainer } from "./systemContainerBootstrap";

const OTHER_SLOT =
  "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc" as UserSystemContainer["systemSlot"];
const ROOT = systemNode({ id: "root-1", slot: null, status: "synced" });

/** A fresh install: only the root is known until the account is listed. */
function freshInstall(listing: ContainerNode[] | "unavailable") {
  let nodes: ContainerNode[] = [ROOT];
  const created = localNode("local-v2", V2_SLOT);
  const ensureSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>
    ) => created,
  );
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) => {
      if (listing === "unavailable") return false;
      nodes = [ROOT, ...listing];
      return true;
    },
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes, ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;
  const ensure = (
    systemContainer: UserSystemContainer,
    isAuthenticated = true,
  ) =>
    ensureSystemBootstrapContainer({
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      isAuthenticated,
      store,
      systemContainer,
    });
  return { created, ensure, ensureSystemContainer, refreshRootLane };
}

test("a signed-in fresh install uses the account's Contacts on an earlier slot instead of creating one", async () => {
  const accountV1 = accountNode("account-v1", V1_SLOT);
  const install = freshInstall([accountV1]);

  expect(await install.ensure(contactsSpec())).toBe(accountV1);
  expect(install.refreshRootLane.mock.calls).toEqual([
    [{ confirmRootChildListing: true, includeActiveRootChildLane: true }],
  ]);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();
});

test("a paired install recognises the account's earlier-slot Contacts by name", async () => {
  const accountV1 = accountNode("account-v1", V1_SLOT);
  const install = freshInstall([accountV1]);

  expect(await install.ensure(contactsSpec("paired"))).toBe(accountV1);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();
});

test("a signed-in fresh install creates nothing while the account's answer is unknown", async () => {
  // A paired install cannot tell a listed, unnamed folder from Contacts.
  const unnamed = freshInstall([unnamedAccountNode("account-v1", V1_SLOT)]);
  expect(await unnamed.ensure(contactsSpec("paired"))).toBeNull();
  expect(unnamed.ensureSystemContainer).not.toHaveBeenCalled();

  const unlisted = freshInstall("unavailable");
  expect(await unlisted.ensure(contactsSpec())).toBeNull();
  expect(unlisted.refreshRootLane).toHaveBeenCalledTimes(1);
  expect(unlisted.ensureSystemContainer).not.toHaveBeenCalled();
});

test("a signed-in fresh install creates Contacts once the account lists none", async () => {
  const other = systemNode({
    id: "other",
    name: "Albums",
    slot: OTHER_SLOT,
    status: "synced",
  });
  // A named folder that is not Contacts does not stand in for it.
  for (const [listing, spec] of [
    [[], contactsSpec()],
    [[other], contactsSpec("paired")],
  ] as const) {
    const install = freshInstall([...listing]);

    expect(await install.ensure(spec)).toBe(install.created);
    expect(install.refreshRootLane).toHaveBeenCalledTimes(1);
    expect(install.ensureSystemContainer.mock.calls).toEqual([
      [
        V2_SLOT,
        "Contacts",
        {
          deferRemoteBootstrap: true,
          deferRemoteSync: true,
          icon: "theme:address-book",
          skipAdvancedManagedRoot: true,
        },
      ],
    ]);
  }
});

test("a signed-out install creates Contacts without asking the account", async () => {
  const install = freshInstall("unavailable");

  expect(await install.ensure(contactsSpec(), false)).toBe(install.created);
  expect(install.refreshRootLane).not.toHaveBeenCalled();
  expect(install.ensureSystemContainer).toHaveBeenCalledTimes(1);
});
