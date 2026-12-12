import { expect, test } from "bun:test";
import {
  type OpenPdf,
  renderPdfThumbnails,
  unreadablePdfRefusal,
} from "./pdfThumbnail";

function named(name: string, message = name): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

type Opened = Awaited<ReturnType<OpenPdf>["promise"]>;

// A stand-in for pdf.js: `opened` is what opening yields, and destroying the
// task may itself fail, as pdf.js's can after a broken load.
function fakeOpen(opened: () => Promise<Opened>, destroyFails = false) {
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

// A document whose first page opens but fails to draw as `error`.
const renderFailing = (error: Error) =>
  fakeOpen(async () => ({
    getPage: async () => ({
      getViewport: ({ scale }) => ({ height: 100 * scale, width: 80 * scale }),
      render: () => ({ promise: Promise.reject(error) }),
    }),
  }));

const input = { bytes: new Uint8Array([1]), edges: [192, 640] };

test("only what pdf.js 6 raises for a file it cannot read is unreadable", () => {
  for (const [error, refusal] of [
    [
      named("InvalidPDFException"),
      { errorName: "InvalidPDFException", refused: "unreadable-pdf" },
    ],
    [
      named("PasswordException"),
      { errorName: "PasswordException", refused: "password-pdf" },
    ],
    // The worker wraps other parse failures, such as a FormatError, so.
    [
      named("UnknownErrorException", "Bad FCHECK in flate stream"),
      { errorName: "UnknownErrorException", refused: "unreadable-pdf" },
    ],
    [new Error("Invalid page request."), { refused: "no-pages" }],
  ] as const) {
    expect([error.message, unreadablePdfRefusal(error)]).toEqual([
      error.message,
      refusal,
    ]);
  }
  // Names pdf.js no longer raises, a worker that failed to load, and a
  // canvas the browser would not give.
  for (const error of [
    named("MissingPDFException"),
    named("UnexpectedResponseException"),
    new Error("Setting up fake worker failed"),
    new TypeError("Cannot read properties of null (reading 'save')"),
  ]) {
    expect([error.message, unreadablePdfRefusal(error)]).toEqual([
      error.message,
      null,
    ]);
  }
  expect(unreadablePdfRefusal("PasswordException")).toBeNull();
});

test("a damaged, locked, or empty PDF is refused, saying why", async () => {
  for (const [unreadable, refused] of [
    [failingOpen(named("PasswordException")), "password-pdf"],
    [pageFailing(new Error("Invalid page request.")), "no-pages"],
    [
      pageFailing(named("UnknownErrorException", "Pages tree is broken")),
      "unreadable-pdf",
    ],
  ] as const) {
    expect(await renderPdfThumbnails(input, unreadable.open)).toEqual(
      expect.objectContaining({ refused }),
    );
    expect(unreadable.destroyed()).toBeGreaterThan(0);
  }
});

test("pdf.js or the browser failing rejects so a later pass retries", async () => {
  const broken = failingOpen(new Error("Setting up fake worker failed"));
  await expect(renderPdfThumbnails(input, broken.open)).rejects.toThrow(
    "Setting up fake worker failed",
  );
  expect(broken.destroyed()).toBeGreaterThan(0);

  // A canvas the browser would not give, or memory running short, mid-draw.
  for (const error of [
    new TypeError("Cannot read properties of null (reading 'save')"),
    new RangeError("Out of memory"),
  ]) {
    const drawing = renderFailing(error);
    await expect(renderPdfThumbnails(input, drawing.open)).rejects.toThrow(
      error.message,
    );
    expect(drawing.destroyed()).toBeGreaterThan(0);
  }
});

test("a cancelled draw rejects, whatever it failed with", async () => {
  const controller = new AbortController();
  controller.abort();
  for (const cancelled of [
    failingOpen(named("PasswordException")),
    pageFailing(named("UnknownErrorException")),
    renderFailing(named("RenderingCancelledException")),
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
  expect(await renderPdfThumbnails(input, locked.open)).toEqual({
    errorName: "PasswordException",
    refused: "password-pdf",
  });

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
