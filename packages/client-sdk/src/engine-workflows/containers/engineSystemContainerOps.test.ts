import { expect, test } from "bun:test";
import type { ContainerNode } from "../../client";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  type EngineContainerOpsContext,
  ensureEngineSystemContainer,
} from "./engineSystemContainerOps";

const ROOT = { id: "own-root", organizationId: "org-1", parentId: null };
const SHARED = { id: "shared", organizationId: "org-bob", parentId: null };

/** Where Contacts is made when the session names these two folders. */
async function parentOfContacts(
  state: {
    containerId: string | null;
    documentContainerId: string | null;
  },
  options: {
    readonly initialNodes?: ReadonlyArray<typeof ROOT>;
    readonly onRefresh?: () => ReadonlyArray<typeof ROOT>;
  } = {},
): Promise<unknown[]> {
  const parents: unknown[] = [];
  let nodes = options.initialNodes ?? [SHARED, ROOT];
  const client = {
    async dispatch(command: {
      params: { organizationId: string; parentId: string };
    }) {
      parents.push([command.params.parentId, command.params.organizationId]);
      return { kind: "unexpected" };
    },
  } as unknown as EngineClient;
  const context = {
    client,
    getNodes: () => nodes as unknown as ContainerNode[],
    getReady: () => true,
    getRuntime: () =>
      ({
        auth: { organizationId: "org-1", userId: "alice" },
        state,
      }) as unknown as ContainerContentsStoreRuntime,
    logError: (message: string, error: unknown) => {
      throw new Error(message, { cause: error });
    },
    refreshLocalContainers: async () => {
      if (options.onRefresh) nodes = options.onRefresh();
    },
  } as unknown as EngineContainerOpsContext;
  await ensureEngineSystemContainer(context, "contacts", "Contacts");
  return parents;
}

test("system folders are made in the verified root, not in the selected folder", async () => {
  expect(
    await parentOfContacts({
      containerId: "shared",
      documentContainerId: "own-root",
    }),
  ).toEqual([["own-root", "org-1"]]);
});

test("refreshes stale container nodes when a newly bootstrapped root is not cached yet", async () => {
  expect(
    await parentOfContacts(
      { containerId: "own-root", documentContainerId: "own-root" },
      { initialNodes: [], onRefresh: () => [ROOT] },
    ),
  ).toEqual([["own-root", "org-1"]]);
});

test("no system folder is made while no root is known", async () => {
  expect(
    await parentOfContacts({
      containerId: "shared",
      documentContainerId: null,
    }),
  ).toEqual([]);
  expect(
    await parentOfContacts({
      containerId: "shared",
      documentContainerId: "not-on-this-device",
    }),
  ).toEqual([]);
});
