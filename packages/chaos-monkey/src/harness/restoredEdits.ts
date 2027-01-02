import { expect } from "bun:test";
import {
  readPreparedText,
  unsentChanges,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { agreeToMoves } from "@tearleads/bob-and-alice/harness/heldPlaces";
import { addsOnly } from "@tearleads/bob-and-alice/harness/refusedEdits";
import { until } from "@tearleads/bob-and-alice/harness/until";
import type {
  SharedDocument,
  World,
} from "@tearleads/bob-and-alice/harness/world";
import { isOffline } from "./chaosState";

/** Whether some device still keeps an edit of `document` that nobody else has. */
export function hasWaitingEdit(
  world: World,
  { documentId }: SharedDocument,
): boolean {
  return world.allUsers.some(({ devices }) =>
    devices.some(
      (device) => world.refusedEdits.on(device, documentId).texts.size > 0,
    ),
  );
}

/**
 * A refused edit waits on its device and is sent once its writer may write
 * again, and one made offline once the device returns, if its user agrees to
 * where the note is by then. Lets every device that is online, and whose user may
 * write now, send what it kept, checks that the note gained exactly those lines,
 * and records the text as the edit it has become, which every other device must
 * then show. Returns whether there was anything to send.
 */
export async function sendRestoredEdits(
  world: World,
  document: SharedDocument,
  timeoutMs = 60_000,
): Promise<boolean> {
  const { documentId } = document;
  const restored = world.allUsers
    .filter(({ userId }) => world.model.canWrite(userId, documentId))
    .flatMap(({ devices }) => devices)
    .filter(
      (device) =>
        !isOffline(device) &&
        world.refusedEdits.on(device, documentId).texts.size > 0,
    );
  const [writer] = restored;
  if (!writer) return false;

  const ref = world.documentRef(document);
  const known = world.model.latestText(documentId);
  const kept = new Set(
    restored.flatMap((device) => [
      ...world.refusedEdits.on(device, documentId).lines,
    ]),
  );
  for (const device of restored) {
    await until(
      async () => {
        await readPreparedText(device, ref);
        const unsent = await unsentChanges(device, documentId);
        if (world.options.agreesToMoves) {
          await agreeToMoves(world.model, device, unsent);
        }
        return unsent.length === 0;
      },
      `${device.label} to send the edit it kept`,
      timeoutMs,
    );
  }
  // Several devices may have sent one, so each reads again after all of them.
  let sent = known;
  for (const device of restored) {
    sent = (await readPreparedText(device, ref)) ?? "";
    const lines = new Set(sent.split("\n"));
    expect({
      device: device.label,
      lost: [...kept].filter((line) => !lines.has(line)),
      onlyAdds: addsOnly(kept, sent, known),
      text: sent,
    }).toEqual({ device: device.label, lost: [], onlyAdds: true, text: sent });
  }
  world.model.edit(documentId, writer.userId, sent);
  for (const device of restored) world.refusedEdits.forget(device, documentId);
  return true;
}
