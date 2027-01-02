import type { AccessLevel } from "@tearleads/bob-and-alice/harness/accessModel";
import { readPreparedDocument } from "@tearleads/bob-and-alice/harness/documentReads";
import { until } from "@tearleads/bob-and-alice/harness/until";
import type {
  Folder,
  SharedDocument,
  User,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { primary } from "@tearleads/bob-and-alice/harness/world";
import { type ChaosState, isOffline } from "./chaosState";

/** Where a folder can move that is to be in no other one. It is Alice's. */
export const ROOT = "Root";

const ENOUGH: Record<"admin" | "write", readonly (AccessLevel | null)[]> = {
  admin: ["admin"],
  write: ["admin", "write"],
};

/**
 * Whether the run has both, and `actor` has `level` or more on `folder`. Nobody
 * does anything but edit while the device they do it on is offline.
 */
export function mayUse(
  state: ChaosState,
  actor: string,
  folder: string,
  level: "admin" | "write",
): boolean {
  const target = state.folders.get(folder);
  const user = state.users.find(({ name }) => name === actor);
  if (!target || !user || isOffline(primary(user))) return false;
  const { model } = state.world;
  return ENOUGH[level].includes(model.containerLevel(user.userId, target.id));
}

/**
 * Waits until the first device of `actor` shows `folder` with the access that
 * `actor` has to it now, as somebody must see a folder to do something with it.
 */
export async function seeFolder(
  world: World,
  actor: User,
  folder: Folder,
): Promise<void> {
  const device = primary(actor);
  const level = world.model.containerLevel(actor.userId, folder.id);
  const tree = await device.tree();
  const shown = () =>
    tree.getSnapshot().nodes.find(({ id }) => id === folder.id)
      ?.effectiveAccessLevel === level;
  await until(
    async () => shown() || ((await tree.refresh()) && shown()),
    `${device.label} to show ${folder.name} with ${level} access`,
  );
}

/** Opens `note` on the first device of `actor`, which may not have it yet. */
export async function seeNote(
  world: World,
  actor: User,
  note: SharedDocument,
): Promise<void> {
  const device = primary(actor);
  if (!(await readPreparedDocument(device, world.documentRef(note)))) {
    throw device.failure("cannot open the note");
  }
}
