import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import type { ContinuityFolder } from "../../document-types/continuity/continuityFolders";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { waitForFoldersSynced } from "./folderSync";
import { loadFolderTree, uniqueFolderName } from "./folderTree";
import { deriveSeedUuid } from "./seedAccount";
import type { SeedRun } from "./seedDocument";
import { throwIfSeedAborted } from "./seedSession";

/**
 * The seed's own id for a dataset folder in this account, the same in every
 * run and dataset version, shaped as the UUID v4 that folder ids use. Only
 * the holder of the signing key can derive it, so no folder of the user's
 * own carries it.
 */
export function seedFolderId(
  signingPrivateKey: Uint8Array,
  parentId: string,
  name: string,
): string {
  return deriveSeedUuid(
    signingPrivateKey,
    "tearleads.continuity",
    `${parentId}/folder/${name}`,
  );
}

const CREATE_FOLDER_ENDPOINT = "POST /containers/with-metadata-document";

function createFolderAttemptFailures(sdk: SeedRun["session"]["sdk"]): number {
  const endpoint = sdk.apiRequests
    .getSnapshot(sdk.identity.signingFingerprint)
    .endpoints.find(
      (candidate) =>
        `${candidate.method} ${candidate.path}` === CREATE_FOLDER_ENDPOINT,
    );
  return endpoint?.failed ?? 0;
}

/**
 * The seed's folder for a dataset folder: the folder with the seed's id,
 * made under `parentId` (the root for top-level folders) when the account has
 * none, and named past any sibling folder of the user's own by that name. Null
 * when the user moved it out of `parentId` or deleted it to Trash: the seed
 * leaves it where it is. A folder emptied from Trash keeps its id on the
 * server, so it cannot be made again.
 */
export async function resolveSeedFolder(
  run: SeedRun,
  folder: ContinuityFolder,
  parentId = run.rootId,
): Promise<string | null> {
  const { session } = run;
  const { sdk } = session;
  throwIfSeedAborted(session.signal);
  const id = seedFolderId(run.signingPrivateKey, parentId, folder.name);
  const { nodes } = await loadFolderTree(session);
  const existing = nodes.find((node) => node.id === id);
  if (existing) return existing.parentId === parentId ? id : null;
  const name = uniqueFolderName(
    folder.name,
    new Set(
      nodes
        .filter((node) => node.parentId === parentId)
        .map((node) => node.name),
    ),
  );
  const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
  const beforeCreateFailures = createFolderAttemptFailures(sdk);
  const node = await tree.createChild(parentId, name, { id });
  if (!node) throw new Error(`Could not create the ${name} folder.`);
  try {
    await waitForFoldersSynced(session, () => tree.getSnapshot().nodes, [id]);
  } catch (error) {
    // The API refuses an id it already holds (returning 409
    // container_manifest_already_exists, which the SDK treats as an idempotent
    // conflict without calling failure.report(), leaving a Trash-emptied folder
    // local-only after hydration); other failures, such as a timeout, pass
    // through as they are.
    const message = String(error);
    const refusedExistingCreate =
      message.includes(CREATE_FOLDER_ENDPOINT) ||
      (message.includes("local-only") &&
        createFolderAttemptFailures(sdk) > beforeCreateFailures);
    if (!refusedExistingCreate) throw error;
    throw new Error(
      `Could not create the ${name} folder. If you emptied the seed's ${folder.name} folder from Trash, the seed cannot make it again in this account.`,
      { cause: error },
    );
  }
  return id;
}
