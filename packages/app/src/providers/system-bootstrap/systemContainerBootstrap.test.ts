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
  V2_SLOT,
} from "./contactsSlot.testUtils";
import {
  ACCOUNT_LISTING_RETRY_CEILING_MS,
  ACCOUNT_LISTING_RETRY_MS,
  accountListingRetryDelayMs,
  ensureSystemBootstrapContainer,
  resolveAccountSystemContainer,
} from "./systemContainerBootstrap";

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
  return { created, ensure, ensureSystemContainer, refreshRootLane, store };
}

test("a signed-in fresh install adopts the account's v2 Contacts instead of creating one", async () => {
  const accountV2 = accountNode("account-v2", V2_SLOT);
  for (const spec of [contactsSpec(), contactsSpec("paired")]) {
    const install = freshInstall([accountV2]);

    expect(await install.ensure(spec)).toBe(accountV2);
    expect(install.refreshRootLane.mock.calls).toEqual([
      [{ confirmRootChildListing: true, includeActiveRootChildLane: true }],
    ]);
    expect(install.ensureSystemContainer).not.toHaveBeenCalled();
  }
});

test("a signed-in fresh install creates nothing while the account listing is unavailable", async () => {
  const unlisted = freshInstall("unavailable");
  expect(await unlisted.ensure(contactsSpec())).toBe("unknown");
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

test("a listing that is refused is an account that could not answer", async () => {
  const failure = new Error("listing refused");
  const logged: unknown[] = [];
  const install = freshInstall([]);
  install.refreshRootLane.mockImplementation(() => Promise.reject(failure));

  expect(
    await resolveAccountSystemContainer({
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      logError: (_message, cause) => logged.push(cause),
      store: install.store,
      systemContainer: contactsSpec(),
    }),
  ).toBe("unknown");
  expect(logged).toEqual([failure]);
  expect(install.ensureSystemContainer).not.toHaveBeenCalled();
});

test("the pause between asks doubles up to its ceiling", () => {
  expect(
    [0, 1, 2, 3, 4, 5, 6, 40].map((asks) => accountListingRetryDelayMs(asks)),
  ).toEqual([5_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  expect(ACCOUNT_LISTING_RETRY_MS).toBe(5_000);
  expect(ACCOUNT_LISTING_RETRY_CEILING_MS).toBe(60_000);
  // A shortened base keeps the same shape.
  expect([1, 2, 3].map((asks) => accountListingRetryDelayMs(asks, 30))).toEqual(
    [30, 60, 120],
  );
});
