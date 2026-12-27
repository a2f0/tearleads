import type { DocumentStore } from "@tearleads/client-sdk";
import type { Device } from "./device";
import { readDocument } from "./documentReads";
import type { SharedDocument, World } from "./world";

/** How long the right text may still appear by itself. */
const LATE_MS = 1_000;
/** Requests from this long before the read are part of the report. */
const BEFORE_MS = 2_000;

/** The part of an open page that shows its text. */
type Page = Pick<DocumentStore, "getSnapshot">;

async function shownWithin(
  store: Page | null,
  expected: string,
): Promise<number | null> {
  if (!store) return null;
  const start = performance.now();
  while (performance.now() - start < LATE_MS) {
    if (store.getSnapshot().text === expected)
      return Math.round(performance.now() - start);
    await Bun.sleep(5);
  }
  return null;
}

/**
 * Says why `device` shows another text than `expected` after a pull that began
 * at `readAt`. The text appears by itself if the page missed what the device had
 * already read. It takes one more pull if the first one ended too early or
 * failed.
 */
export async function reportOldText(input: {
  readonly device: Device;
  readonly document: SharedDocument;
  readonly expected: string;
  readonly readAt: number;
  readonly store: Page | null;
  readonly text: string | null;
  readonly world: World;
}): Promise<string> {
  const { device, document, expected, readAt, store, text, world } = input;
  const took = Math.round(performance.now() - readAt);
  const requests = world.allUsers
    .flatMap(({ devices }) => devices)
    .flatMap(({ transport }) => transport.requestsSince(readAt - BEFORE_MS))
    .sort((one, other) => one.at - other.at)
    .map(({ line }) => line);
  const status = await device.engine
    .dispatch({ method: "syncStatus" })
    .catch(String);
  const lanes = device.storage.persistent
    ? device.failedLanes()
    : "unavailable (in-memory backing)";
  const late = await shownWithin(store, expected);
  let outcome = `The right text appeared by itself ${late} ms later.`;
  if (late === null) {
    outcome = await readDocument(device, world.documentRef(document)).then(
      (again) =>
        again?.getSnapshot().text === expected
          ? "The right text took one more pull."
          : "The right text is missing after one more pull, too.",
      (error) => `One more pull failed: ${String(error)}`,
    );
  }
  return [
    device.failure(
      `shows ${JSON.stringify(text)} instead of ${JSON.stringify(expected)} after a pull of ${took} ms`,
    ).message,
    outcome,
    `failed lanes: ${JSON.stringify(lanes)}`,
    `sync status: ${JSON.stringify(status)}`,
    `requests of all devices, from ${BEFORE_MS} ms before the pull:`,
    ...requests,
  ].join("\n");
}
