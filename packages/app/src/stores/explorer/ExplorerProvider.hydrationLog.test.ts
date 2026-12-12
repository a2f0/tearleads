import { expect, test } from "bun:test";
import { createContainerContentsStore as createExplorerStore } from "@tearleads/client-sdk";
import { createMockApiClient } from "@tearleads/test-utils";
import {
  ensureContainerTables,
  ensureDocumentTables,
  listedContainer,
} from "../../../test/helpers/explorer-provider/explorerProviderFixtures";
import {
  createSqlRuntime,
  runtimeWithPatch,
} from "../../../test/helpers/explorer-provider/explorerProviderHarness";
import {
  closeExplorerRuntime,
  createContainerTreeLanes,
  saveListedContainer,
} from "../../../test/helpers/explorer-provider/explorerSessionFixtures";
import { createSignedExplorerDirectory } from "../../../test/helpers/explorer-provider/signedExplorerDirectory";
import { waitForCondition } from "../../../test/helpers/waitForCondition";

test("explorer hydration logs a fresh-bootstrap re-pull as reconciling already-local containers, not new downloads", async () => {
  let runtime = await createSqlRuntime();
  const updatedAt = "2026-05-05T00:00:00.000Z";
  const logs: string[] = [];

  const root = listedContainer({
    id: "root-container",
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "root-access-state-hash-1",
    metadataDocumentId: "root-metadata-document",
    organizationId: "org-2",
    parentId: null,
    updatedAt,
  });
  const contacts = listedContainer({
    id: "contacts-container",
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "contacts-access-state-hash-1",
    metadataDocumentId: "contacts-metadata-document",
    organizationId: "org-2",
    parentId: "root-container",
    updatedAt,
  });
  const trash = listedContainer({
    id: "trash-container",
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "trash-access-state-hash-1",
    metadataDocumentId: "trash-metadata-document",
    organizationId: "org-2",
    parentId: "root-container",
    updatedAt,
  });

  runtime = runtimeWithPatch(runtime, {
    apiClient: createMockApiClient({
      ...runtime.apiClient,
      ...(await createSignedExplorerDirectory([root])),
      listContainerParentLanes: createContainerTreeLanes([
        root,
        contacts,
        trash,
      ]),
    }),
    isAuthenticated: true,
    online: true,
    util: {
      ...runtime.util,
      log: (message: string) => {
        logs.push(message);
      },
    },
  });

  let store: ReturnType<typeof createExplorerStore> | null = null;
  try {
    const { execSql } = runtime.infra;
    await ensureContainerTables(execSql);
    await ensureDocumentTables(execSql);
    // Mirrors device-first bootstrap: the containers already live locally
    // (system containers have deterministic ids), with timestamps that match
    // what the server returns, so the server re-pull is a genuine no-op.
    const local = { localUpdatedAt: updatedAt };
    await saveListedContainer(execSql, root, { ...local, name: "/" });
    await saveListedContainer(execSql, contacts, {
      ...local,
      name: "Contacts",
    });
    await saveListedContainer(execSql, trash, { ...local, name: "Trash" });

    const createdStore = createExplorerStore(runtime);
    store = createdStore;
    createdStore.updateRuntime(runtime);

    await waitForCondition(async () => {
      await createdStore.refresh();
      return logs.some((message) => message.startsWith("Container contents:"));
    }, "Explorer hydration never emitted a container-contents log.");

    const hydrationLogs = logs.filter((message) =>
      message.startsWith("Container contents:"),
    );
    // The re-pull only reconciled containers the device already had — the log
    // must say so rather than implying new containers came down from the server.
    expect(
      hydrationLogs.some((message) =>
        /reconciled \d+ already-local container\(s\) with the server/.test(
          message,
        ),
      ),
    ).toBe(true);
    expect(hydrationLogs.some((message) => message.includes("hydrated"))).toBe(
      false,
    );
  } finally {
    closeExplorerRuntime(runtime, store);
  }
});
