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
async function parentOfContacts(state: {
  containerId: string | null;
  documentContainerId: string | null;
}): Promise<unknown[]> {
  const parents: unknown[] = [];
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
    getNodes: () => [SHARED, ROOT] as unknown as ContainerNode[],
    getReady: () => true,
    getRuntime: () =>
      ({
        auth: { organizationId: "org-1", userId: "alice" },
        state,
      }) as unknown as ContainerContentsStoreRuntime,
    logError: (message: string, error: unknown) => {
      throw new Error(message, { cause: error });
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
