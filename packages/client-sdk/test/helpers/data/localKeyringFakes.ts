import type { LocalKeyringManifestStorage } from "../../../src/client/localKeyring";

export function createTestManifestStorage(): LocalKeyringManifestStorage {
  const values = new Map<string, string>();

  return {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}
