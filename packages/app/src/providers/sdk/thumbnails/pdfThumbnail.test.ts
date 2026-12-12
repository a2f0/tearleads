import { expect, test } from "bun:test";
import {
  isUndrawablePdfError,
  type OpenPdf,
  renderPdfThumbnails,
} from "./pdfThumbnail";

function named(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

// A stand-in for pdf.js: `opened` is what opening yields, and destroying the
// task may itself fail, as pdf.js's can after a broken load.
function fakeOpen(
  opened: () => ReturnType<OpenPdf>["promise"],
  destroyFails = false,
) {
  let destroyed = 0;
  const open: OpenPdf = () => ({
    destroy: async () => {
      destroyed += 1;
      if (destroyFails) throw new Error("destroy failed");
    },
    promise: opened(),
  });
  return { destroyed: () => destroyed, open };
}

const failingOpen = (error: Error, destroyFails = false) =>
  fakeOpen(() => Promise.reject(error), destroyFails);

// A document that opened, but whose first page fails as `error`.
const pageFailing = (error: Error) =>
  fakeOpen(async () => ({
    getPage: async () => {
      throw error;
    },
  }));

const input = { bytes: new Uint8Array([1]), edges: [192, 640] };

test("only the errors pdf.js 6 raises for an unopenable file are undrawable", () => {
  for (const name of ["InvalidPDFException", "PasswordException"]) {
    expect([name, isUndrawablePdfError(named(name))]).toEqual([name, true]);
  }
  // Names pdf.js no longer raises, and a worker that failed to load.
  for (const name of ["MissingPDFException", "UnexpectedResponseException"]) {
    expect([name, isUndrawablePdfError(named(name))]).toEqual([name, false]);
  }
  expect(isUndrawablePdfError(new Error("worker failed to load"))).toBe(false);
  expect(isUndrawablePdfError("PasswordException")).toBe(false);
});

test("a damaged or locked PDF draws nothing and is not retried", async () => {
  const locked = failingOpen(named("PasswordException"));
  expect(await renderPdfThumbnails(input, locked.open)).toBeNull();
  expect(locked.destroyed()).toBeGreaterThan(0);
});

test("a PDF that opens without a drawable first page draws nothing", async () => {
  for (const error of [
    new Error("Invalid page request."),
    named("UnknownErrorException", "Pages tree is broken"),
  ]) {
    const empty = pageFailing(error);
    expect(await renderPdfThumbnails(input, empty.open)).toBeNull();
    expect(empty.destroyed()).toBeGreaterThan(0);
  }
});

test("pdf.js failing, or a cancelled draw, rejects so a later pass retries", async () => {
  const broken = failingOpen(new Error("Setting up fake worker failed"));
  await expect(renderPdfThumbnails(input, broken.open)).rejects.toThrow(
    "Setting up fake worker failed",
  );
  expect(broken.destroyed()).toBeGreaterThan(0);

  const controller = new AbortController();
  controller.abort();
  for (const cancelled of [
    failingOpen(named("PasswordException")),
    pageFailing(named("RenderingCancelledException")),
  ]) {
    await expect(
      renderPdfThumbnails(
        { ...input, signal: controller.signal },
        cancelled.open,
      ),
    ).rejects.toThrow();
  }
});

test("a failed teardown never replaces the draw's own result or error", async () => {
  const locked = failingOpen(named("PasswordException"), true);
  expect(await renderPdfThumbnails(input, locked.open)).toBeNull();

  const broken = failingOpen(new Error("worker failed to load"), true);
  await expect(renderPdfThumbnails(input, broken.open)).rejects.toThrow(
    "worker failed to load",
  );

  // Cancelling tears the task down, which ends the open; a failed teardown
  // there goes unreported, and the draw rejects as cancelled.
  const controller = new AbortController();
  let endOpen: (error: Error) => void = () => undefined;
  let destroyed = 0;
  const draw = renderPdfThumbnails(
    { ...input, signal: controller.signal },
    () => ({
      destroy: async () => {
        destroyed += 1;
        endOpen(named("AbortException"));
        throw new Error("destroy failed");
      },
      promise: new Promise((_, reject) => {
        endOpen = reject;
      }),
    }),
  );
  controller.abort();
  await expect(draw).rejects.toThrow("AbortException");
  expect(destroyed).toBeGreaterThan(0);
});
