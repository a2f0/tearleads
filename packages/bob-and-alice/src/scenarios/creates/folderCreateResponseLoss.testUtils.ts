import { expect } from "bun:test";
import type { Device } from "../../harness/device";
import type { ObservedRequest } from "../../harness/transport";

export const FOLDER_CREATE_PATH = "/containers/with-metadata-document";

export function isPost(path: string) {
  return (request: ObservedRequest): boolean =>
    request.method === "POST" && request.path === path;
}

export interface LostFolderCreate {
  readonly device: Device;
  readonly folderId: string;
  /** Ends the outage that swallowed the create's response. */
  readonly reconnect: () => void;
}

/**
 * `device` creates the folder `name` in `parentId`. The API commits the create
 * and the device never sees the response: its connection is down from then on.
 */
export async function loseCommittedFolderCreate(
  device: Device,
  parentId: string,
  name: string,
): Promise<LostFolderCreate> {
  const tree = await device.tree();
  const lost = device.transport.hold(
    "after-response",
    isPost(FOLDER_CREATE_PATH),
  );
  let down = false;
  device.transport.overrideResponses(
    () => down,
    () => new Response("Network is down", { status: 503 }),
  );
  const created = await tree.createChild(parentId, name);
  if (!created) throw device.failure(`could not queue ${name}`);
  expect((await lost.wait()).status).toBe(200);
  down = true;
  device.setOnline(false);
  lost.drop();
  await device.idle();
  return {
    device,
    folderId: created.id,
    reconnect: () => {
      down = false;
    },
  };
}
