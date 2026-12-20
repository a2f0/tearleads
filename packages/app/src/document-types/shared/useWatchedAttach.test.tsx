import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { DocumentAttachmentUpload } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import { toolDocumentProjectorDefinition } from "@tearleads/app-domain/document-types/tool/toolDocumentDefinition";
import {
  createDomainScope,
  createEngineRuntimeShell,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { LogProvider } from "../../providers/logging/LogProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import {
  ATTACH_FAILED_LABEL,
  AttachmentPreviewNotice,
} from "./AttachmentPreviewNotice";
import { useDocumentAttachmentSelection } from "./useDocumentAttachmentSelection";
import { useWatchedAttach } from "./useWatchedAttach";

let domainScope = createDomainScope();
let restoreRuntime = () => {};

beforeEach(() => {
  domainScope = createDomainScope();
  const runtime = spyOn(Runtime, "useTearleadsRuntime").mockImplementation(
    () => ({ state: { domainScope } }) as Runtime.RuntimeSnapshot,
  );
  restoreRuntime = () => runtime.mockRestore();
});

afterEach(() => {
  cleanup();
  restoreRuntime();
});

type Attach = () => void | Promise<void>;

const refuse = (): Promise<void> =>
  Promise.reject(new Error("the file is gone"));

const show = (localId: string, attach: Attach) =>
  renderHook((shown) => useWatchedAttach(shown.localId, shown.attach), {
    initialProps: { attach, localId },
  });

test("a failed attach is remembered until the next one works", async () => {
  const { rerender, result } = show("note", refuse);
  expect(result.current.attachFailed).toBe(false);

  await act(async () => {
    await expect(result.current.attach()).rejects.toThrow("the file is gone");
  });
  expect(result.current.attachFailed).toBe(true);

  const next = Promise.withResolvers<void>();
  rerender({ attach: () => next.promise, localId: "note" });
  let attached: Promise<void> | undefined;
  act(() => {
    attached = result.current.attach();
  });
  expect(result.current.attachFailed).toBe(true);

  await act(async () => {
    next.resolve();
    await attached;
  });
  expect(result.current.attachFailed).toBe(false);
});

test("a failed attach stays known when an overlapping one works", async () => {
  const fail = Promise.withResolvers<void>();
  const work = Promise.withResolvers<void>();
  const answers = [fail.promise, work.promise];
  const { result } = show("note", () => answers.shift());

  await act(async () => {
    const first = result.current.attach().catch(() => undefined);
    const second = result.current.attach();
    fail.reject(new Error("the file is gone"));
    work.resolve();
    await Promise.all([first, second]);
  });

  expect(result.current.attachFailed).toBe(true);
});

test.each([
  ["first.jpg", ["first.jpg"]],
  ["second.jpg", ["first.jpg", "second.jpg"]],
])(
  "a failed attach stays known when only %s of two chosen files fails",
  async (missing, expected) => {
    const attempts: string[] = [];
    const replace = async (
      _slotId: string,
      { name }: DocumentAttachmentUpload,
    ) => {
      attempts.push(name);
      if (name === missing) throw new Error("the file is gone");
    };
    const { result } = renderHook(
      () => {
        const { attach, attachFailed, reportAttachFailed } = useWatchedAttach(
          "tool",
          replace,
        );
        const choose = useDocumentAttachmentSelection({
          errorMessage: "photo failed",
          onFailed: reportAttachFailed,
          replaceAttachment: attach,
          slots: toolDocumentProjectorDefinition.slots,
        });
        return { attachFailed, choose };
      },
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <LogProvider>{children}</LogProvider>
        ),
      },
    );
    const files = [
      new File(["1"], "first.jpg"),
      new File(["2"], "second.jpg"),
    ] as unknown as FileList;

    await act(() => result.current.choose("equipment-photos", files));
    expect(attempts).toEqual(expected);
    expect(result.current.attachFailed).toBe(true);
  },
);

test("a late failure is shown on its own document only", async () => {
  const late = Promise.withResolvers<void>();
  const { rerender, result } = show("first", () => late.promise);
  const pending = result.current.attach().catch(() => undefined);

  rerender({ attach: () => Promise.resolve(), localId: "second" });
  await act(async () => {
    late.reject(new Error("the file is gone"));
    await pending;
  });
  expect(result.current.attachFailed).toBe(false);

  rerender({ attach: () => Promise.resolve(), localId: "first" });
  expect(result.current.attachFailed).toBe(true);
});

test("a failed attach is shown again when its document is opened again", async () => {
  const before = show("note", refuse);
  await act(() => before.result.current.attach().catch(() => undefined));
  before.unmount();

  const again = show("note", () => Promise.resolve());
  expect(again.result.current.attachFailed).toBe(true);
});

test("a failed attach outlives the first sign-in and ends with the sign-out", async () => {
  const shell = createEngineRuntimeShell({
    apiBaseUrl: "http://localhost:3001",
    identityProvisioning: "manual",
  });
  const followShell = () => {
    domainScope = shell.domainScope;
  };
  followShell();
  const { rerender, result } = show("note", refuse);
  await act(() => result.current.attach().catch(() => undefined));
  expect(result.current.attachFailed).toBe(true);

  // The account takes over what was done on this device before.
  shell.session.setContext({
    authToken: "token",
    defaultOrganizationId: "organization",
    isAuthenticated: true,
    organizationId: "organization",
    userId: "user",
  });
  followShell();
  rerender({ attach: refuse, localId: "note" });
  expect(result.current.attachFailed).toBe(true);

  shell.session.logout();
  followShell();
  rerender({ attach: refuse, localId: "note" });
  expect(result.current.attachFailed).toBe(false);
  shell.dispose();
});

test("the notice tells the user that a file was not attached", () => {
  const blobStore = createMemoryBlobStore();
  const view = render(<AttachmentPreviewNotice blobStore={blobStore} />);
  expect(view.queryByRole("alert")).toBeNull();

  view.rerender(<AttachmentPreviewNotice attachFailed blobStore={blobStore} />);
  expect(view.getByRole("alert").textContent).toBe(ATTACH_FAILED_LABEL);
});
