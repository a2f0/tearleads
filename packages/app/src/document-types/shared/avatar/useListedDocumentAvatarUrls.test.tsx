import { afterEach, expect, test } from "bun:test";
import type { BlobBytes, BlobStore } from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  type ListedDocument,
  useListedDocumentAvatarUrls,
} from "./useListedDocumentAvatarUrls";

afterEach(cleanup);

test("listed rows show the avatars they carry, without opening documents", async () => {
  const reads: string[] = [];
  const blobStore = {
    openByteSource: async (storageKey: string) => {
      reads.push(storageKey);
      const bytes = new Uint8Array([1, 2, 3, 4]) as BlobBytes;
      return { byteLength: bytes.byteLength, read: async () => bytes };
    },
  } as unknown as BlobStore;
  const documents: ReadonlyArray<ListedDocument> = [
    {
      avatar: { byteLength: 4, mimeType: "image/png", storageKey: "held" },
      localId: "contact-1",
    },
    { avatar: null, localId: "contact-2" },
    { localId: "note-1" },
  ];

  const view = renderHook(() =>
    useListedDocumentAvatarUrls(documents, blobStore),
  );

  await waitFor(() =>
    expect(view.result.current).toEqual({
      "contact-1": expect.stringMatching(/^blob:/u),
    }),
  );
  expect(reads).toEqual(["held"]);
});

test("without a blob store nothing is shown", () => {
  const view = renderHook(() =>
    useListedDocumentAvatarUrls(
      [
        {
          avatar: { byteLength: 4, mimeType: "image/png", storageKey: "held" },
          localId: "contact-1",
        },
      ],
      null,
    ),
  );
  expect(view.result.current).toEqual({});
});
