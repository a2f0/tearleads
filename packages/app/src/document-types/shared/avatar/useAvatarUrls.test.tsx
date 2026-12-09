import { afterEach, expect, test } from "bun:test";
import type { BlobBytes, BlobStore } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type AvatarEntry, useAvatarUrls } from "./useAvatarUrls";

afterEach(cleanup);

function makeEntry(id: string, storageKey: string): AvatarEntry {
  return {
    avatar: {
      byteLength: 4,
      mimeType: "image/png",
      storageKey,
    },
    id,
  };
}

test("useAvatarUrls commits incrementally across entry refreshes without discarding loaded URLs", async () => {
  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };

  try {
    const readKeys: string[] = [];
    const secondRead = Promise.withResolvers<BlobBytes | null>();
    const blobStore = {
      openByteSource: async (storageKey: string) => {
        readKeys.push(storageKey);
        if (storageKey === "key-1") {
          const bytes = new Uint8Array([1, 2, 3, 4]) as BlobBytes;
          return { byteLength: bytes.byteLength, read: async () => bytes };
        }
        const bytes = await secondRead.promise;
        return bytes
          ? { byteLength: bytes.byteLength, read: async () => bytes }
          : null;
      },
    } as unknown as BlobStore;

    const view = renderHook(
      ({ entries }: { entries: ReadonlyArray<AvatarEntry> }) =>
        useAvatarUrls(entries, blobStore),
      {
        initialProps: {
          entries: [makeEntry("c1", "key-1"), makeEntry("c2", "key-2")],
        },
      },
    );

    // First avatar publishes immediately even while the second read is pending.
    await waitFor(() =>
      expect(view.result.current).toEqual({
        c1: expect.stringMatching(/^blob:/u),
      }),
    );
    const { c1: firstUrl = "" } = view.result.current;
    expect(readKeys).toEqual(["key-1", "key-2"]);

    // Rotating entries mid-load (sync snapshot churn) must not revoke or re-read c1.
    view.rerender({
      entries: [makeEntry("c1", "key-1"), makeEntry("c2", "key-2")],
    });
    expect(revokedUrls).toEqual([]);
    expect(view.result.current).toEqual({ c1: firstUrl });

    await act(async () => {
      secondRead.resolve(new Uint8Array([5, 6, 7, 8]) as BlobBytes);
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(view.result.current).toEqual({
        c1: firstUrl,
        c2: expect.stringMatching(/^blob:/u),
      }),
    );
    const settledMap = view.result.current;
    const { c2: secondUrl = "" } = settledMap;
    expect(readKeys.filter((key) => key === "key-1")).toHaveLength(1);

    // Subsequent identical entry refresh keeps the exact urlById reference.
    view.rerender({
      entries: [makeEntry("c1", "key-1"), makeEntry("c2", "key-2")],
    });
    expect(view.result.current).toBe(settledMap);

    // Removing c1 revokes only c1 while preserving c2.
    view.rerender({ entries: [makeEntry("c2", "key-2")] });
    expect(revokedUrls).toEqual([firstUrl]);
    expect(view.result.current).toEqual({ c2: secondUrl });

    view.unmount();
    expect(revokedUrls).toEqual([firstUrl, secondUrl]);
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});

test("useAvatarUrls continues loading remaining avatars when one read throws and retries failed keys", async () => {
  let failFirst = true;
  const blobStore = {
    openByteSource: async (storageKey: string) => {
      if (storageKey === "key-1" && failFirst) {
        throw new Error("decryption unavailable");
      }
      const bytes = new TextEncoder().encode(storageKey) as BlobBytes;
      return { byteLength: bytes.byteLength, read: async () => bytes };
    },
  } as unknown as BlobStore;

  const view = renderHook(
    ({ entries }: { entries: ReadonlyArray<AvatarEntry> }) =>
      useAvatarUrls(entries, blobStore),
    {
      initialProps: {
        entries: [makeEntry("c1", "key-1"), makeEntry("c2", "key-2")],
      },
    },
  );

  // c2 must still publish even though c1 threw.
  await waitFor(() =>
    expect(view.result.current).toEqual({
      c2: expect.stringMatching(/^blob:/u),
    }),
  );

  // Once the transient failure clears, a subsequent refresh retries c1.
  failFirst = false;
  view.rerender({
    entries: [makeEntry("c1", "key-1"), makeEntry("c2", "key-2")],
  });
  await waitFor(() =>
    expect(view.result.current).toEqual({
      c1: expect.stringMatching(/^blob:/u),
      c2: expect.stringMatching(/^blob:/u),
    }),
  );
});

test("useAvatarUrls prevents a stale store read from clearing or overwriting a new store load", async () => {
  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };

  try {
    const readA = Promise.withResolvers<BlobBytes | null>();
    const readB = Promise.withResolvers<BlobBytes | null>();
    let readsOnB = 0;
    const storeA = {
      openByteSource: async () => {
        const bytes = await readA.promise;
        return bytes
          ? { byteLength: bytes.byteLength, read: async () => bytes }
          : null;
      },
    } as unknown as BlobStore;
    const storeB = {
      openByteSource: async () => {
        readsOnB += 1;
        const bytes = await readB.promise;
        return bytes
          ? { byteLength: bytes.byteLength, read: async () => bytes }
          : null;
      },
    } as unknown as BlobStore;

    const view = renderHook(
      ({
        blobStore,
        entries,
      }: {
        blobStore: BlobStore;
        entries: ReadonlyArray<AvatarEntry>;
      }) => useAvatarUrls(entries, blobStore),
      {
        initialProps: {
          blobStore: storeA,
          entries: [makeEntry("c1", "key-1")],
        },
      },
    );

    // Switch to storeB while storeA's read is still pending.
    view.rerender({
      blobStore: storeB,
      entries: [makeEntry("c1", "key-1")],
    });
    expect(readsOnB).toBe(1);

    // storeA finishes late: its URL must be revoked, and storeB's in-flight load
    // must remain active (rerendering must not start a duplicate read on storeB).
    await act(async () => {
      readA.resolve(new Uint8Array([1, 2]) as BlobBytes);
      await Promise.resolve();
    });
    expect(revokedUrls).toHaveLength(1);
    expect(view.result.current).toEqual({});

    view.rerender({
      blobStore: storeB,
      entries: [makeEntry("c1", "key-1")],
    });
    expect(readsOnB).toBe(1);

    await act(async () => {
      readB.resolve(new Uint8Array([3, 4]) as BlobBytes);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(view.result.current).toEqual({
        c1: expect.stringMatching(/^blob:/u),
      }),
    );
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});
