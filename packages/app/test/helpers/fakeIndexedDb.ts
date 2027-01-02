import { createFakeIndexedDb } from "@tearleads/test-utils";
import type { RestoreList } from "./undoAfterEach";

/** Gives the page this IndexedDB, or an empty fake one, until the test ends. */
export function installIndexedDb(
  restores: RestoreList,
  indexedDb: object = createFakeIndexedDb(),
): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: indexedDb,
    writable: true,
  });
  restores.push(() => {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  });
}
