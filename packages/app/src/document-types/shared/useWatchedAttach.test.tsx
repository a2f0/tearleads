import { afterEach, expect, test } from "bun:test";
import { createMemoryBlobStore } from "@tearleads/client-sdk";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import {
  ATTACH_FAILED_LABEL,
  AttachmentPreviewNotice,
} from "./AttachmentPreviewNotice";
import { useWatchedAttach } from "./useWatchedAttach";

afterEach(cleanup);

const refuse = (): Promise<void> =>
  Promise.reject(new Error("the file is gone"));

test("a failed attach is remembered until the next one works", async () => {
  let attachFile = refuse;
  const attach = () => attachFile();
  const { result } = renderHook(() => useWatchedAttach(attach));
  expect(result.current.attachFailed).toBe(false);

  await act(async () => {
    await expect(result.current.attach()).rejects.toThrow("the file is gone");
  });
  expect(result.current.attachFailed).toBe(true);

  attachFile = () => Promise.resolve();
  await act(() => result.current.attach());
  expect(result.current.attachFailed).toBe(false);
});

test("a failed attach stays known when an overlapping one works", async () => {
  const fail = Promise.withResolvers<void>();
  const work = Promise.withResolvers<void>();
  const answers = [fail.promise, work.promise];
  const attach = () => answers.shift();
  const { result } = renderHook(() => useWatchedAttach(attach));

  await act(async () => {
    const first = result.current.attach().catch(() => undefined);
    const second = result.current.attach();
    fail.reject(new Error("the file is gone"));
    work.resolve();
    await Promise.all([first, second]);
  });

  expect(result.current.attachFailed).toBe(true);
});

test("a late failure of the document shown before hides no other failure", async () => {
  const late = Promise.withResolvers<void>();
  const before = () => late.promise;
  const { rerender, result } = renderHook(
    ({ attach }) => useWatchedAttach(attach),
    { initialProps: { attach: before } },
  );
  const pending = result.current.attach().catch(() => undefined);

  rerender({ attach: refuse });
  await act(() => result.current.attach().catch(() => undefined));
  expect(result.current.attachFailed).toBe(true);

  await act(async () => {
    late.reject(new Error("the file is gone"));
    await pending;
  });
  expect(result.current.attachFailed).toBe(true);
});

test("a failed attach is not shown on another document", async () => {
  const { rerender, result } = renderHook(
    ({ attach }) => useWatchedAttach(attach),
    { initialProps: { attach: refuse } },
  );
  await act(() => result.current.attach().catch(() => undefined));
  expect(result.current.attachFailed).toBe(true);

  rerender({ attach: () => Promise.resolve() });
  expect(result.current.attachFailed).toBe(false);
});

test("the notice tells the user that a file was not attached", () => {
  const blobStore = createMemoryBlobStore();
  const view = render(<AttachmentPreviewNotice blobStore={blobStore} />);
  expect(view.queryByRole("alert")).toBeNull();

  view.rerender(<AttachmentPreviewNotice attachFailed blobStore={blobStore} />);
  expect(view.getByRole("alert").textContent).toBe(ATTACH_FAILED_LABEL);
});
