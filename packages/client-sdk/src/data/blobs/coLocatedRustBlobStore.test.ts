import { describe, expect, test } from "bun:test";
import type { CoLocatedRustEngineCommand } from "../../sqlite/engine-worker/coLocatedRustEngineCoordinator";
import type { CoLocatedRustEngineResultPayload } from "../../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import { createBlobByteSource } from "./blobContracts";
import { createCoLocatedRustBlobStore } from "./coLocatedRustBlobStore";

function createFakeBlobCoordinator() {
  const map = new Map<string, Uint8Array>();
  return {
    async execute(
      command: CoLocatedRustEngineCommand,
    ): Promise<CoLocatedRustEngineResultPayload> {
      if (command.method === "writeBlob") {
        map.set(command.storageKey, command.bytes.slice());
        return { byteLength: command.bytes.byteLength, kind: "blobWritten" };
      }
      if (command.method === "readBlob") {
        const hit = map.get(command.storageKey) ?? null;
        return { bytes: hit ? hit.slice() : null, kind: "blobRead" };
      }
      if (command.method === "deleteBlob") {
        map.delete(command.storageKey);
        return { kind: "blobDeleted" };
      }
      throw new Error(`Unexpected command ${command.method}`);
    },
    keys: () => [...map.keys()],
  };
}

describe("createCoLocatedRustBlobStore", () => {
  test("isolates namespaced and un-namespaced keys without collision and supports full BlobStore contract", async () => {
    const coordinator = createFakeBlobCoordinator();
    const rootStore = createCoLocatedRustBlobStore(coordinator);
    const nsA = createCoLocatedRustBlobStore(coordinator, {
      namespace: "ns-a",
    });
    const nsB = createCoLocatedRustBlobStore(coordinator, {
      namespace: "ns-b",
    });

    const payload = new TextEncoder().encode("synchronous-opfs-blob-bytes");
    await nsA.writeBytes("item-1", payload);
    await nsB.writeBytes("item-1", new TextEncoder().encode("other-ns"));
    await rootStore.writeBytes(
      "ns-a/item-1",
      new TextEncoder().encode("root-key"),
    );

    expect(await nsA.readBytes("item-1")).toEqual(payload);
    expect(
      new TextDecoder().decode(
        (await nsB.readBytes("item-1")) ?? new Uint8Array(),
      ),
    ).toBe("other-ns");
    expect(
      new TextDecoder().decode(
        (await rootStore.readBytes("ns-a/item-1")) ?? new Uint8Array(),
      ),
    ).toBe("root-key");

    const source = await nsA.openByteSource("item-1");
    expect(source).not.toBeNull();
    expect(source?.byteLength).toBe(payload.byteLength);
    if (source) {
      expect(new TextDecoder().decode(await source.read(0, 11))).toBe(
        "synchronous",
      );
    }

    await nsA.writeByteSource(
      "item-2",
      createBlobByteSource(new TextEncoder().encode("streamed-source")),
    );
    expect(
      new TextDecoder().decode(
        (await nsA.readBytes("item-2")) ?? new Uint8Array(),
      ),
    ).toBe("streamed-source");

    await expect(
      nsA.writeBytes("item-1", payload, () => {
        throw new Error("stale-caller");
      }),
    ).rejects.toThrow("stale-caller");

    await nsA.deleteBytes("item-1");
    expect(await nsA.readBytes("item-1")).toBeNull();
    expect(await rootStore.readBytes("ns-a/item-1")).not.toBeNull();

    // Unexpected response kinds fail closed on read/write/delete.
    const badStore = createCoLocatedRustBlobStore({
      execute: async () => ({ kind: "opened" }),
    });
    await expect(badStore.readBytes("k")).rejects.toThrow(
      /Unexpected response kind/i,
    );
    await expect(badStore.writeBytes("k", new Uint8Array([1]))).rejects.toThrow(
      /Unexpected response kind/i,
    );
    await expect(badStore.deleteBytes("k")).rejects.toThrow(
      /Unexpected response kind/i,
    );
  });
});
