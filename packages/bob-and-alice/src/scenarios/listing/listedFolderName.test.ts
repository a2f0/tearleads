import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readFolderName } from "../../harness/documentReads";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import { type Folder, type User, World } from "../../harness/world";
import {
  editListedFolders,
  privateAndSharedFolder,
} from "./listedFolder.testUtils";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const PROJECTIONS_PATH = "/containers/writer-projections/query";

interface MetadataDocument {
  documentManifestContainerPaths?: unknown[];
}

interface ProjectionResult {
  readonly containerId: string;
  metadataDocument?: MetadataDocument;
  readonly projection?: { readonly path?: unknown };
}

/** The metadata document the honest listing names for `folder`. */
async function metadataDocumentOf(
  actual: World,
  alice: User,
  folder: Folder,
): Promise<string> {
  let found: string | null = null;
  const [scout] = await actual.newPreparedDevice(alice, (device) =>
    editListedFolders(device, ({ id, metadataDocumentId }) => {
      if (id === folder.id && metadataDocumentId) found = metadataDocumentId;
      return false;
    }),
  );
  await scout.holdFolder(folder.id);
  await scout.idle();
  if (!found) throw scout.failure(`${folder.name} has no metadata document`);
  return found;
}

/**
 * Serves `source`'s metadata document, honestly signed and with the folder
 * path it cites, as the one of `target` while `isLying` holds.
 */
function serveMetadataOf(
  device: Device,
  source: string,
  target: string,
  isLying: () => boolean,
): () => number {
  let served = 0;
  let addedSource = false;
  const matches = ({ path }: { readonly path: string }) =>
    isLying() && path === PROJECTIONS_PATH;
  device.transport.rewriteRequests(matches, (body) => {
    const request = body as { containerIds?: string[] };
    const ids = request.containerIds ?? [];
    addedSource = ids.includes(target) && !ids.includes(source);
    return addedSource ? { ...request, containerIds: [...ids, source] } : body;
  });
  device.transport.rewriteResponses(matches, (body) => {
    const response = body as { results?: ProjectionResult[] };
    const from = response.results?.find((r) => r.containerId === source);
    const to = response.results?.find((r) => r.containerId === target);
    if (to?.metadataDocument && from?.metadataDocument) {
      to.metadataDocument = {
        ...from.metadataDocument,
        documentManifestContainerPaths: [
          ...(from.metadataDocument.documentManifestContainerPaths ?? []),
          from.projection?.path,
        ],
      };
      served += 1;
    }
    if (!addedSource) return body;
    return {
      ...response,
      results: response.results?.filter((r) => r.containerId !== source),
    };
  });
  return () => served;
}

const CASES = [
  { by: "Alice", lie: "listing" },
  { by: "Alice", lie: "listing and projection" },
  { by: "Bob", lie: "listing and projection" },
] as const;

// Alice has a folder "Private". The server names another folder's metadata
// document for it: one that Alice wrote, or one that Bob wrote for a folder of
// his in a folder they share. The signed heads stay as they are, so the lie
// never names the folder. The name still arrives: at once if only the listing
// lied, and otherwise at the latest once the server answers honestly, with no
// new listing.
for (const { by, lie } of CASES) {
  test(`a folder keeps its signed name when ${by} wrote the other document (${lie})`, async () => {
    world = await World.create();
    const { alice, bob, shared, target } = await privateAndSharedFolder(world);
    const source =
      by === "Alice"
        ? shared
        : await world.createFolder(bob, shared, "Named by Bob");
    const otherDocumentId = await metadataDocumentOf(world, alice, source);

    let isLying = true;
    const [second, { edited, served }] = await world.newPreparedDevice(
      alice,
      (device) => ({
        edited: editListedFolders(device, (folder) => {
          if (!isLying || folder.id !== target.id) return false;
          folder.metadataDocumentId = otherDocumentId;
          return true;
        }),
        served:
          lie === "listing and projection"
            ? serveMetadataOf(device, source.id, target.id, () => isLying)
            : null,
      }),
    );
    await second.holdFolder(target.id);
    await second.holdFolder(source.id);
    const name = await readFolderName(second, target.id);
    expect(edited()).toBeGreaterThan(0);
    expect(name).not.toBe(source.name);
    if (served) expect(served()).toBeGreaterThan(0);
    else expect(name).toBe("Private");

    isLying = false;
    const isNamed = async () =>
      (await readFolderName(second, target.id)) === "Private";
    await until(isNamed, "the folder's signed name", 60_000);

    // Only the document is bound to the signed head: a rename still arrives.
    const owner = alice.devices[0];
    if (!owner) throw new Error("alice has no device");
    await (await owner.tree()).renameContainer(target.id, "Renamed");
    await owner.idle();
    const isRenamed = async () =>
      (await readFolderName(second, target.id)) === "Renamed";
    await until(isRenamed, "the folder's new name");
    expectNoSecurityIncidents(world);
  }, 240_000);
}
