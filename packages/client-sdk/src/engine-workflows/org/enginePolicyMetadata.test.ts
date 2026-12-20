import { expect, test } from "bun:test";
import type {
  EngineWasmContainerSummary,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { loadEngineOrgMetadataContainer } from "./enginePolicyMetadata";

const ORGANIZATION_ID = "11111111-2222-4333-8444-555555555555";
const SLOT = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORGANIZATION_ID,
});

type Folder = Pick<
  EngineWasmContainerSummary,
  "claimedSystemSlot" | "id" | "systemSlot"
> & {
  readonly isRefused?: boolean;
  readonly isUnreadable?: boolean;
  readonly organizationId?: string;
  /** Where the folder's signed head puts it, if not at the organization's top. */
  readonly signedPlace?: "another organization" | "another folder";
  /** The role in the folder's signed head. */
  readonly signedSlot: string | null;
};

/** An engine that holds `folders` and verifies the head of the one asked for. */
function engineWith(folders: readonly Folder[]) {
  const asked: string[] = [];
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const status = (extra: object) =>
    ({
      activeForegroundWorkflowIds: [],
      activeHttpRequestIds: [],
      authenticated: true,
      effects: [],
      lastWorkflowResult: null,
      lifecycle: "active",
      pendingHttpRequestId: null,
      ...extra,
    }) as unknown as EngineWasmSyncStatus;
  const answer = (id: string) => {
    const folder = folders.find((item) => item.id === id);
    if (folder?.isUnreadable) return [];
    const place = folder?.signedPlace;
    const state = {
      containerId: id,
      organizationId:
        place === "another organization" ? "org-bob" : ORGANIZATION_ID,
      systemSlot: folder?.signedSlot ?? null,
    };
    const parent = { state: { containerId: "parent" } };
    const path = place === "another folder" ? [parent, { state }] : [{ state }];
    const projection = { path };
    return [{ containerId: id, kind: "projection", projection }];
  };
  const client = {
    dispatch(command: EngineClientCommand) {
      if (command.method === "listContainers") {
        const containers = folders.map((folder) => ({
          organizationId: ORGANIZATION_ID,
          ...folder,
        }));
        return Promise.resolve({ containers, kind: "containers" });
      }
      if (command.method !== "syncQueryContainerProjections") {
        return Promise.resolve({ kind: "syncStatus", status: status({}) });
      }
      const id = command.containerIds[0] ?? "";
      asked.push(id);
      const result = folders.find((item) => item.id === id)?.isRefused
        ? { error: `${id} was refused`, ok: false }
        : { ok: true, results: answer(id) };
      const lastWorkflowResult = {
        kind: "containerProjectionsQuery",
        requestId: asked.length,
        ...result,
      };
      return Promise.resolve({
        kind: "syncStatus",
        status: status({ lastWorkflowResult }),
      });
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as EngineClient;
  return { asked, client };
}

const confirmed: Folder = {
  id: "metadata",
  signedSlot: SLOT,
  systemSlot: SLOT,
};
const claimed: Folder = {
  claimedSystemSlot: SLOT,
  id: "listed",
  signedSlot: SLOT,
  systemSlot: null,
};

test("a folder whose role is still the listing's claim is found by its signed head", async () => {
  const { asked, client } = engineWith([claimed]);
  const found = await loadEngineOrgMetadataContainer(client, ORGANIZATION_ID);
  expect(found.projection).toMatchObject({
    path: [{ state: { containerId: "listed" } }],
  });
  expect(asked).toEqual(["listed"]);
});

test("a folder that only the listing calls the metadata folder is refused", async () => {
  const { client } = engineWith([{ ...claimed, signedSlot: null }]);
  await expect(
    loadEngineOrgMetadataContainer(client, ORGANIZATION_ID),
  ).rejects.toThrow("has not been discovered");
});

test("a decoy that is listed first does not hide the metadata folder", async () => {
  const decoys: ReadonlyArray<Partial<Folder>> = [
    { signedSlot: null },
    { signedPlace: "another folder" },
    { signedPlace: "another organization" },
  ];
  for (const decoy of decoys) {
    const { asked, client } = engineWith([
      { ...claimed, ...decoy, id: "decoy" },
      claimed,
    ]);
    const found = await loadEngineOrgMetadataContainer(client, ORGANIZATION_ID);
    expect(found.projection).toMatchObject({
      path: [{ state: { containerId: "listed" } }],
    });
    expect(asked).toEqual(["decoy", "listed"]);
  }
});

test("a false role that an older version stored does not hide the metadata folder", async () => {
  const stored = { ...confirmed, signedSlot: null };
  const { asked, client } = engineWith([stored, claimed]);
  const found = await loadEngineOrgMetadataContainer(client, ORGANIZATION_ID);
  expect(found.projection).toMatchObject({
    path: [{ state: { containerId: "listed" } }],
  });
  expect(asked).toEqual(["metadata", "listed"]);
  await expect(
    loadEngineOrgMetadataContainer(
      engineWith([stored]).client,
      ORGANIZATION_ID,
    ),
  ).rejects.toThrow("has not been discovered");
});

test("a confirmed role comes before a claimed one, and other organizations do not count", async () => {
  const both = engineWith([{ ...claimed, signedSlot: null }, confirmed]);
  await loadEngineOrgMetadataContainer(both.client, ORGANIZATION_ID);
  expect(both.asked).toEqual(["metadata"]);
  const twice = engineWith([
    { ...claimed, signedSlot: null, systemSlot: SLOT },
  ]);
  await expect(
    loadEngineOrgMetadataContainer(twice.client, ORGANIZATION_ID),
  ).rejects.toThrow("has not been discovered");
  expect(twice.asked).toEqual(["listed"]);
  const other = engineWith([{ ...claimed, organizationId: "org-bob" }]);
  await expect(
    loadEngineOrgMetadataContainer(other.client, ORGANIZATION_ID),
  ).rejects.toThrow("has not been discovered");
  expect(other.asked).toEqual([]);
});

test("a folder that cannot be read now is not called undiscovered", async () => {
  const unreadable = { ...claimed, id: "unreadable", isUnreadable: true };
  const decoy = { ...claimed, id: "decoy", signedSlot: null };
  for (const folders of [[unreadable], [unreadable, decoy]]) {
    await expect(
      loadEngineOrgMetadataContainer(
        engineWith(folders).client,
        ORGANIZATION_ID,
      ),
    ).rejects.toThrow("is unavailable");
  }
  const { client } = engineWith([unreadable, claimed]);
  const found = await loadEngineOrgMetadataContainer(client, ORGANIZATION_ID);
  expect(found.projection).toMatchObject({
    path: [{ state: { containerId: "listed" } }],
  });
});

test("a folder whose read is refused does not hide the metadata folder", async () => {
  const refused = { ...claimed, id: "refused", isRefused: true };
  const { asked, client } = engineWith([refused, claimed]);
  const found = await loadEngineOrgMetadataContainer(client, ORGANIZATION_ID);
  expect(found.projection).toMatchObject({
    path: [{ state: { containerId: "listed" } }],
  });
  expect(asked).toEqual(["refused", "listed"]);
  await expect(
    loadEngineOrgMetadataContainer(
      engineWith([refused, { ...claimed, signedSlot: null }]).client,
      ORGANIZATION_ID,
    ),
  ).rejects.toThrow("refused was refused");
});
