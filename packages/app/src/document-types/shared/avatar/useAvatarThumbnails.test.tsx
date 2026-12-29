import { afterEach, expect, test } from "bun:test";
import type {
  BlobBytes,
  BlobStore,
  BlobThumbnailSize,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  type AvatarEntry,
  type AvatarUrlById,
  useAvatarUrlsFrom,
} from "./useAvatarUrls";

afterEach(cleanup);

class FakeThumbnails {
  readonly stored = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly reads: string[] = [];
  private readonly listeners = new Set<(storageKey: string | null) => void>();

  read = async (storageKey: string, size: BlobThumbnailSize) => {
    this.reads.push(`${storageKey}@${size}`);
    const bytes = this.stored.get(storageKey);
    return bytes ? { bytes, mimeType: "image/webp" } : null;
  };

  subscribeChanges = (listener: (storageKey: string | null) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  draw(storageKey: string) {
    this.stored.set(storageKey, new Uint8Array([9]));
    for (const listener of this.listeners) listener(storageKey);
  }
}

function recordingStore() {
  const reads: string[] = [];
  const store = {
    openByteSource: async (storageKey: string) => {
      reads.push(storageKey);
      const bytes = new Uint8Array([1, 2, 3, 4]) as BlobBytes;
      return { byteLength: bytes.byteLength, read: async () => bytes };
    },
  } as unknown as BlobStore;
  return { reads, store };
}

function photo(id: string, storageKey: string, byteLength = 4): AvatarEntry {
  return { avatar: { byteLength, mimeType: "image/png", storageKey }, id };
}

test("a cached thumbnail is shown without reading the image", async () => {
  const thumbnails = new FakeThumbnails();
  thumbnails.stored.set("key-1", new Uint8Array([9]));
  const { reads, store } = recordingStore();
  const entries = [photo("c1", "key-1")];
  const view = renderHook(() => useAvatarUrlsFrom(entries, store, thumbnails));

  await waitFor(() =>
    expect(view.result.current).toEqual({
      c1: expect.stringMatching(/^blob:/u),
    }),
  );
  expect(thumbnails.reads).toEqual(["key-1@small"]);
  expect(reads).toEqual([]);
});

test("a drawn thumbnail replaces a shown image, and fills one too large to show", async () => {
  const thumbnails = new FakeThumbnails();
  const { reads, store } = recordingStore();
  const entries = [
    photo("small", "key-1"),
    photo("large", "key-2", 50 * 1024 * 1024),
  ];
  const rendered: AvatarUrlById[] = [];
  const view = renderHook(() => {
    const urls = useAvatarUrlsFrom(entries, store, thumbnails);
    rendered.push(urls);
    return urls;
  });

  // Without thumbnails the small image shows itself; the large one nothing.
  await waitFor(() =>
    expect(Object.keys(view.result.current)).toEqual(["small"]),
  );
  expect(reads).toEqual(["key-1"]);
  const { small: original } = view.result.current;

  act(() => thumbnails.draw("key-2"));
  await waitFor(() =>
    expect(Object.keys(view.result.current).sort()).toEqual(["large", "small"]),
  );

  const shownFrom = rendered.length;
  act(() => thumbnails.draw("key-1"));
  await waitFor(() => {
    const { small } = view.result.current;
    expect(small).not.toBe(original);
  });
  // The shown image stays until its thumbnail replaces it, with no gap.
  for (const { small } of rendered.slice(shownFrom)) {
    expect(small).toStartWith("blob:");
  }
  expect(reads).toEqual(["key-1"]);
});

test("a large avatar without a thumbnail does not re-read on repeated list refreshes", async () => {
  const thumbnails = new FakeThumbnails();
  const { reads, store } = recordingStore();
  let entries = [photo("large", "key-big", 50 * 1024 * 1024)];
  const view = renderHook(() => useAvatarUrlsFrom(entries, store, thumbnails));

  await waitFor(() => expect(thumbnails.reads).toEqual(["key-big@small"]));
  expect(view.result.current).toEqual({});

  // Re-render with a fresh entries array referencing the same storage key.
  entries = [photo("large", "key-big", 50 * 1024 * 1024)];
  view.rerender();
  await Promise.resolve();
  expect(thumbnails.reads).toEqual(["key-big@small"]);
  expect(reads).toEqual([]);

  // Drawing its thumbnail loads and publishes it.
  act(() => thumbnails.draw("key-big"));
  await waitFor(() =>
    expect(view.result.current).toEqual({
      large: expect.stringMatching(/^blob:/u),
    }),
  );
  expect(thumbnails.reads).toEqual(["key-big@small", "key-big@small"]);
});

test("a rejected thumbnail read on a large avatar retries on the next list refresh", async () => {
  const thumbnails = new FakeThumbnails();
  let shouldReject = true;
  const originalRead = thumbnails.read;
  thumbnails.read = async (storageKey, size) => {
    if (shouldReject) {
      thumbnails.reads.push(`${storageKey}@${size}`);
      throw new Error("transient read failure");
    }
    return originalRead(storageKey, size);
  };
  const { store } = recordingStore();
  let entries = [photo("large", "key-flaky", 50 * 1024 * 1024)];
  const view = renderHook(() => useAvatarUrlsFrom(entries, store, thumbnails));

  await waitFor(() => expect(thumbnails.reads).toEqual(["key-flaky@small"]));
  expect(view.result.current).toEqual({});

  // Once the transient failure clears, the next sync refresh retries and loads.
  shouldReject = false;
  thumbnails.stored.set("key-flaky", new Uint8Array([9]));
  entries = [photo("large", "key-flaky", 50 * 1024 * 1024)];
  view.rerender();
  await waitFor(() =>
    expect(view.result.current).toEqual({
      large: expect.stringMatching(/^blob:/u),
    }),
  );
  expect(thumbnails.reads).toEqual(["key-flaky@small", "key-flaky@small"]);
});

test("a PDF waits for its cached thumbnail without reading raw PDF bytes, and a small SVG gallery avatar loads its own bytes", async () => {
  const thumbnails = new FakeThumbnails();
  const { reads, store } = recordingStore();
  let entries: ReadonlyArray<AvatarEntry> = [
    {
      avatar: {
        byteLength: 1024,
        mimeType: "application/pdf",
        storageKey: "key-pdf",
      },
      id: "pdf-1",
    },
    {
      avatar: {
        byteLength: 1024,
        mimeType: "image/svg+xml",
        storageKey: "key-svg",
      },
      id: "svg-1",
    },
    {
      avatar: {
        byteLength: 1024,
        mimeType: " IMAGE/PNG ; charset=binary ",
        storageKey: "key-upper",
      },
      id: "upper-1",
    },
  ];
  const view = renderHook(() => useAvatarUrlsFrom(entries, store, thumbnails));

  // The small SVG gallery avatar loads its own bytes without querying thumbnails;
  // uppercase IMAGE/PNG checks thumbnails then falls back to its own bytes;
  // the PDF queries thumbnails and never reads raw PDF bytes.
  await waitFor(() =>
    expect(view.result.current).toEqual({
      "svg-1": expect.stringMatching(/^blob:/u),
      "upper-1": expect.stringMatching(/^blob:/u),
    }),
  );
  expect(thumbnails.reads).toEqual(["key-pdf@small", "key-upper@small"]);
  expect(reads).toEqual(["key-svg", "key-upper"]);

  // Repeated refreshes keep the PDF settled in `awaiting-thumbnail`.
  entries = [...entries];
  view.rerender();
  await Promise.resolve();
  expect(thumbnails.reads).toEqual(["key-pdf@small", "key-upper@small"]);
  expect(reads).toEqual(["key-svg", "key-upper"]);

  // Once the PDF thumbnail finishes drawing, the cached image URL publishes.
  act(() => thumbnails.draw("key-pdf"));
  await waitFor(() =>
    expect(view.result.current).toEqual({
      "pdf-1": expect.stringMatching(/^blob:/u),
      "svg-1": expect.stringMatching(/^blob:/u),
      "upper-1": expect.stringMatching(/^blob:/u),
    }),
  );
  expect(reads).toEqual(["key-svg", "key-upper"]);
});
