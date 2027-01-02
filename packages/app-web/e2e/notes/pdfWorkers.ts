import type { Page } from "@playwright/test";

/** Counts the PDF workers the page starts and ends. Call before it loads. */
export async function countPdfWorkers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NativeWorker = globalThis.Worker;
    let created = 0;
    let terminated = 0;
    Object.defineProperty(globalThis, "__pdfWorkersCreated", {
      get: () => created,
    });
    Object.defineProperty(globalThis, "__pdfWorkersTerminated", {
      get: () => terminated,
    });
    globalThis.Worker = class extends NativeWorker {
      private readonly pdfWorker: boolean;

      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.pdfWorker = String(url).includes("/pdf.worker.js");
        if (this.pdfWorker) created += 1;
      }

      override terminate() {
        if (this.pdfWorker) terminated += 1;
        super.terminate();
      }
    };
  });
}

/**
 * Waits until every PDF worker has ended, with more than `startedBefore`
 * started in all. Returns how many were started.
 */
export async function waitForPdfWorkersToEnd(
  page: Page,
  startedBefore = 0,
): Promise<number> {
  const ended = await page.waitForFunction((previousCount) => {
    const state = globalThis as typeof globalThis & {
      __pdfWorkersCreated?: number;
      __pdfWorkersTerminated?: number;
    };
    const created = state.__pdfWorkersCreated ?? 0;
    return created === state.__pdfWorkersTerminated && created > previousCount
      ? created
      : false;
  }, startedBefore);
  return Number(await ended.jsonValue());
}
