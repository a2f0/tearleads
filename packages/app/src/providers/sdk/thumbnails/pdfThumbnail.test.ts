import { expect, test } from "bun:test";
import {
  isUndrawablePdfError,
  type OpenPdf,
  renderPdfThumbnails,
} from "./pdfThumbnail";

function named(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function failingOpen(error: Error) {
  let destroyed = 0;
  const open: OpenPdf = () => ({
    destroy: async () => {
      destroyed += 1;
    },
    promise: Promise.reject(error),
  });
  return { destroyed: () => destroyed, open };
}

const input = { bytes: new Uint8Array([1]), edges: [192, 640] };

test("a file's own fault is undrawable; anything else may succeed later", () => {
  for (const name of [
    "InvalidPDFException",
    "MissingPDFException",
    "PasswordException",
    "UnexpectedResponseException",
  ]) {
    expect([name, isUndrawablePdfError(named(name))]).toEqual([name, true]);
  }
  expect(isUndrawablePdfError(new Error("worker failed to load"))).toBe(false);
  expect(isUndrawablePdfError("PasswordException")).toBe(false);
});

test("a damaged or locked PDF draws nothing and is not retried", async () => {
  const locked = failingOpen(named("PasswordException"));
  expect(await renderPdfThumbnails(input, locked.open)).toBeNull();
  expect(locked.destroyed()).toBeGreaterThan(0);
});

test("pdf.js failing, or a cancelled draw, rejects so a later pass retries", async () => {
  const broken = failingOpen(new Error("Setting up fake worker failed"));
  await expect(renderPdfThumbnails(input, broken.open)).rejects.toThrow(
    "Setting up fake worker failed",
  );
  expect(broken.destroyed()).toBeGreaterThan(0);

  const controller = new AbortController();
  controller.abort();
  const cancelled = failingOpen(named("PasswordException"));
  await expect(
    renderPdfThumbnails(
      { ...input, signal: controller.signal },
      cancelled.open,
    ),
  ).rejects.toThrow("PasswordException");
});
