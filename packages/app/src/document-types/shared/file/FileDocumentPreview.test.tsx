import { afterEach, expect, test } from "bun:test";
import { AUTOMATIC_BLOB_PREVIEW_MAX_BYTES } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobStore, DocumentAttachment } from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createStubBackgroundAudioPlayer } from "../../../../test/helpers/backgroundAudioPlayerStub";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import { useFileDocumentPreview } from "./FileDocumentPreview";

// The document intent records a small image...
const attachment: DocumentAttachment = {
  contentSha256: "1".repeat(64),
  byteLength: 4,
  mimeType: "image/png",
  name: "report.png",
  slotId: "image-slot",
};

function createBlobStore(heldByteLength: number) {
  const calls = { opened: 0, read: 0, readBytes: 0 };
  const blobStore: BlobStore = {
    deleteBytes: async () => undefined,
    openByteSource: async () => {
      calls.opened += 1;
      return {
        byteLength: heldByteLength,
        read: async (_offset: number, byteLength: number) => {
          calls.read += 1;
          return new Uint8Array(byteLength);
        },
      };
    },
    readBytes: async () => {
      calls.readBytes += 1;
      return null;
    },
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
  return { blobStore, calls };
}

afterEach(cleanup);

const noopLogError = () => undefined;

function rejectingBlobStore(failure: Error): BlobStore {
  return {
    deleteBytes: async () => undefined,
    openByteSource: async () => {
      throw failure;
    },
    readBytes: async () => null,
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
}

test("an oversized held attachment is not read for the automatic preview", async () => {
  // ...while the held (flagged, validly signed) bytes are past the limit.
  const { blobStore, calls } = createBlobStore(
    AUTOMATIC_BLOB_PREVIEW_MAX_BYTES + 1,
  );
  const hook = renderHook(() =>
    useFileDocumentPreview({
      attachments: [attachment],
      attachmentStorageKeyBySlotId: { "image-slot": "held-image" },
      blobStore,
      logError: noopLogError,
    }),
  );
  expect(hook.result.current?.content).toEqual({ status: "loading" });
  await waitFor(() =>
    expect(hook.result.current?.content).toEqual({ status: "unavailable" }),
  );
  expect(calls.opened).toBe(1);
  expect(calls.read).toBe(0);
  expect(calls.readBytes).toBe(0);
});

test("a held attachment within the limit is read for the automatic preview", async () => {
  const { blobStore, calls } = createBlobStore(4);
  renderHook(() =>
    useFileDocumentPreview({
      attachments: [attachment],
      attachmentStorageKeyBySlotId: { "image-slot": "held-image" },
      blobStore,
      logError: noopLogError,
    }),
  );
  await waitFor(() => expect(calls.read).toBe(1));
  expect(calls.readBytes).toBe(0);
});

test("a failed preview read is reported with its original error", async () => {
  const failure = new Error("corrupt local bytes");
  const blobStore = rejectingBlobStore(failure);
  const logged: [string | Error, unknown][] = [];
  const hook = renderHook(() =>
    useFileDocumentPreview({
      attachments: [attachment],
      attachmentStorageKeyBySlotId: { "image-slot": "held-image" },
      blobStore,
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
    }),
  );
  await waitFor(() =>
    expect(logged).toEqual([["Failed to load file preview", failure]]),
  );
  expect(hook.result.current?.content).toEqual({ status: "unavailable" });
});

test("a preview read that lost its database is not reported", async () => {
  // The runtime is rebooted underneath in-flight reads on an identity switch
  // or Explorer retry; that is a benign outcome, not a defect.
  const blobStore = rejectingBlobStore(new Error("DB has been closed."));
  const logged: [string | Error, unknown][] = [];
  const hook = renderHook(() =>
    useFileDocumentPreview({
      attachments: [attachment],
      attachmentStorageKeyBySlotId: { "image-slot": "held-image" },
      blobStore,
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
    }),
  );
  await waitFor(() =>
    expect(hook.result.current?.content).toEqual({ status: "unavailable" }),
  );
  expect(logged).toEqual([]);
});

test("one file's text is not shown while another's loads", async () => {
  const textBlobStore = (textByKey: Readonly<Record<string, string>>) => ({
    ...createBlobStore(0).blobStore,
    openByteSource: async (storageKey: string) => {
      const bytes = new TextEncoder().encode(textByKey[storageKey]);
      return { byteLength: bytes.byteLength, read: async () => bytes };
    },
  });
  const blobStore = textBlobStore({ first: "one", second: "two" });
  const attachments = [
    { ...attachment, mimeType: "application/xml", name: "feed.xml" },
  ];
  const hook = renderHook(
    ({ storageKey }) =>
      useFileDocumentPreview({
        attachments,
        attachmentStorageKeyBySlotId: { "image-slot": storageKey },
        blobStore,
        logError: noopLogError,
      }),
    { initialProps: { storageKey: "first" } },
  );
  const text = (value: string) => ({
    kind: "text",
    status: "ready",
    text: value,
    truncated: false,
  });
  await waitFor(() =>
    expect(hook.result.current?.content).toMatchObject(text("one")),
  );

  hook.rerender({ storageKey: "second" });
  expect(hook.result.current?.content).toEqual({ status: "loading" });
  await waitFor(() =>
    expect(hook.result.current?.content).toMatchObject(text("two")),
  );
});

test("defers reading audio bytes when a native background audio player is configured", async () => {
  const { blobStore, calls } = createBlobStore(128);
  const audioAttachment: DocumentAttachment = {
    byteLength: 128,
    contentSha256: "2".repeat(64),
    mimeType: "audio/mpeg",
    name: "memo.mp3",
    slotId: "audio-slot",
  };
  const backgroundAudioPlayer = createStubBackgroundAudioPlayer();
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    backgroundAudioPlayer,
    wsUrl: "ws://localhost:3001/events",
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AppHostConfigProvider value={hostConfig}>{children}</AppHostConfigProvider>
  );

  const hook = renderHook(
    () =>
      useFileDocumentPreview({
        attachments: [audioAttachment],
        attachmentStorageKeyBySlotId: { "audio-slot": "held-audio" },
        blobStore,
        logError: noopLogError,
      }),
    { wrapper },
  );

  await waitFor(() =>
    expect(hook.result.current?.content).toEqual({
      kind: "audio",
      status: "ready",
      url: "",
    }),
  );
  expect(calls.opened).toBe(0);
  expect(calls.read).toBe(0);
  expect(calls.readBytes).toBe(0);
  expect(hook.result.current?.audioTrack?.trackId).toBe("held-audio");
});
