import { afterEach, expect, test } from "bun:test";
import type { BlobThumbnailSize } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useCachedThumbnailUrlFrom } from "./useCachedThumbnailUrl";

afterEach(cleanup);

class FakeThumbnailCache {
  readonly stored = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly reads: string[] = [];
  private readonly listeners = new Set<(storageKey: string) => void>();

  read = async (storageKey: string, size: BlobThumbnailSize) => {
    this.reads.push(`${storageKey}@${size}`);
    const bytes = this.stored.get(storageKey);
    return bytes ? { bytes, mimeType: "image/webp" } : null;
  };

  subscribeChanges = (listener: (storageKey: string) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  change(storageKey: string, bytes: Uint8Array<ArrayBuffer> | null) {
    if (bytes) this.stored.set(storageKey, bytes);
    else this.stored.delete(storageKey);
    for (const listener of this.listeners) listener(storageKey);
  }
}

test("without a client or a source there is nothing to read", () => {
  const cache = new FakeThumbnailCache();
  expect(
    renderHook(() => useCachedThumbnailUrlFrom(null, "photo", "small")).result
      .current,
  ).toEqual({ status: "absent", url: null });
  expect(
    renderHook(() => useCachedThumbnailUrlFrom(cache, null, "small")).result
      .current,
  ).toEqual({ status: "absent", url: null });
  expect(cache.reads).toEqual([]);
});

test("a drawn thumbnail is shown, and redrawn or dropped as its source changes", async () => {
  const cache = new FakeThumbnailCache();
  const view = renderHook(() =>
    useCachedThumbnailUrlFrom(cache, "photo", "large"),
  );
  expect(view.result.current.status).toBe("loading");
  await waitFor(() => expect(view.result.current.status).toBe("absent"));

  act(() => cache.change("other", new Uint8Array([1])));
  act(() => cache.change("photo", new Uint8Array([2])));
  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  const first = view.result.current.url;
  expect(first).toStartWith("blob:");

  act(() => cache.change("photo", null));
  await waitFor(() => expect(view.result.current.status).toBe("absent"));
  expect(cache.reads).toEqual(["photo@large", "photo@large", "photo@large"]);
});

test("a read that finishes after its source changed is dropped", async () => {
  const cache = new FakeThumbnailCache();
  cache.stored.set("a", new Uint8Array([1]));
  let storageKey = "a";
  const view = renderHook(() =>
    useCachedThumbnailUrlFrom(cache, storageKey, "small"),
  );
  storageKey = "b";
  view.rerender();
  await waitFor(() => expect(cache.reads).toEqual(["a@small", "b@small"]));
  await waitFor(() => expect(view.result.current.status).toBe("absent"));
});

test("a changed source never shows the previous source's revoked URL", async () => {
  const cache = new FakeThumbnailCache();
  cache.stored.set("a", new Uint8Array([1]));
  let storageKey = "a";
  const seen: Array<string | null> = [];
  const view = renderHook(() => {
    const result = useCachedThumbnailUrlFrom(cache, storageKey, "small");
    seen.push(result.url);
    return result;
  });
  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  const first = view.result.current.url;
  seen.length = 0;

  storageKey = "b";
  view.rerender();
  await waitFor(() => expect(view.result.current.status).toBe("absent"));
  expect(seen).not.toContain(first);
});

test("a changed client reads again rather than showing the old one's URL", async () => {
  const first = new FakeThumbnailCache();
  first.stored.set("photo", new Uint8Array([1]));
  const second = new FakeThumbnailCache();
  let cache = first;
  const view = renderHook(() =>
    useCachedThumbnailUrlFrom(cache, "photo", "small"),
  );
  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  cache = second;
  view.rerender();
  expect(view.result.current).toEqual({ status: "loading", url: null });
  await waitFor(() => expect(view.result.current.status).toBe("absent"));
});
