import { afterEach, expect, test } from "bun:test";
import type { Thumbnails } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { THUMBNAILS_STORAGE_KEY } from "../../providers/sdk/thumbnails/thumbnailPreference";
import {
  ThumbnailSettingsPanel,
  type ThumbnailSettingsSource,
} from "./ThumbnailSettings";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

class FakeThumbnails implements ThumbnailSettingsSource {
  enabled = true;
  canClear = true;
  backfill: Thumbnails["backfill"] = { status: "idle" };
  clearCalls = 0;
  clearImpl: () => Promise<number> = async () => 3;
  private readonly listeners = new Set<() => void>();

  clear = async () => {
    this.clearCalls += 1;
    return this.clearImpl();
  };

  setEnabled = (enabled: boolean) => {
    this.enabled = enabled;
    this.emit();
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  progress(phase: Thumbnails["backfill"]) {
    this.backfill = phase;
    this.emit();
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

const TEST_DELAYS = { enterMs: 25, exitMs: 45 } as const;

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("the switch saves the device's choice and applies it", () => {
  const thumbnails = new FakeThumbnails();
  const view = render(<ThumbnailSettingsPanel thumbnails={thumbnails} />);
  const toggle = view.getByRole("switch", { name: "Generate thumbnails" });
  expect(toggle).toHaveProperty("checked", true);
  expect(toggle.getAttribute("aria-describedby")).toBeTruthy();
  const status = view.getByRole("status");
  expect(status.className).toContain("thumbnail-settings-status");
  expect(status.textContent).toBe("");

  fireEvent.click(toggle);
  expect(thumbnails.enabled).toBe(false);
  expect(globalThis.localStorage.getItem(THUMBNAILS_STORAGE_KEY)).toBe(
    "disabled",
  );
  expect(toggle).toHaveProperty("checked", false);
});

test("brief backfill scans stay hidden instead of flickering during sync", async () => {
  const thumbnails = new FakeThumbnails();
  const view = render(
    <ThumbnailSettingsPanel
      statusDelays={TEST_DELAYS}
      thumbnails={thumbnails}
    />,
  );
  const status = view.getByRole("status");
  expect(status.textContent).toBe("");

  // Rapid check-then-idle cycles shorter than enterMs never flash text.
  act(() => thumbnails.progress({ done: 0, status: "running", total: 0 }));
  expect(status.textContent).toBe("");
  act(() => thumbnails.progress({ status: "idle" }));
  act(() => thumbnails.progress({ done: 0, status: "running", total: 1 }));
  act(() => thumbnails.progress({ done: 1, status: "running", total: 1 }));
  act(() => thumbnails.progress({ status: "idle" }));
  await waitMs(TEST_DELAYS.enterMs + 25);
  expect(status.textContent).toBe("");
});

test("a sustained backfill shows progress steadily and holds briefly across batches", async () => {
  const thumbnails = new FakeThumbnails();
  const view = render(
    <ThumbnailSettingsPanel
      statusDelays={TEST_DELAYS}
      thumbnails={thumbnails}
    />,
  );
  const status = view.getByRole("status");
  expect(status.textContent).toBe("");

  const running = (done: number, total: number): Thumbnails["backfill"] => ({
    done,
    status: "running",
    total,
  });
  act(() => thumbnails.progress(running(0, 0)));
  expect(status.textContent).toBe("");
  await waitFor(() =>
    expect(status.textContent).toBe(
      "Checking for attachments without thumbnails…",
    ),
  );

  act(() => thumbnails.progress(running(3, 10)));
  expect(status.textContent).toBe("Generating thumbnails: 3 of 10");

  // A chained pass querying SQLite keeps the current count instead of flashing Checking.
  act(() => thumbnails.progress(running(0, 0)));
  expect(status.textContent).toBe("Generating thumbnails: 3 of 10");

  act(() => thumbnails.progress(running(12, 10)));
  expect(status.textContent).toBe("Generating thumbnails: 10 of 10");

  // Going idle holds briefly so a quick follow-up batch does not blink off.
  act(() => thumbnails.progress({ status: "idle" }));
  expect(status.textContent).toBe("Generating thumbnails: 10 of 10");
  // A no-op check during the exit hold does not flash Checking.
  act(() => thumbnails.progress(running(0, 0)));
  expect(status.textContent).toBe("Generating thumbnails: 10 of 10");
  act(() => thumbnails.progress({ status: "idle" }));

  // Real work arriving before exitMs transitions straight back to visible.
  act(() => thumbnails.progress(running(1, 2)));
  expect(status.textContent).toBe("Generating thumbnails: 1 of 2");

  // Settling lets the status clear cleanly once exitMs elapses.
  act(() => thumbnails.progress({ status: "idle" }));
  await waitFor(() => expect(status.textContent).toBe(""));
});

test("clearing the thumbnail cache gives immediate feedback and survives quick no-op scans", async () => {
  const thumbnails = new FakeThumbnails();
  let finishClear: ((count: number) => void) | null = null;
  thumbnails.clearImpl = () =>
    new Promise<number>((resolve) => {
      finishClear = resolve;
    });

  const view = render(
    <ThumbnailSettingsPanel
      statusDelays={TEST_DELAYS}
      thumbnails={thumbnails}
    />,
  );
  const button = view.getByRole("button", { name: "Clear thumbnail cache" });
  const status = view.getByRole("status");
  expect(button).toHaveProperty("disabled", false);

  // Clicking Clear while backfill text is visible immediately replaces it.
  act(() => thumbnails.progress({ done: 2, status: "running", total: 5 }));
  await waitFor(() =>
    expect(status.textContent).toBe("Generating thumbnails: 2 of 5"),
  );

  fireEvent.click(button);
  expect(thumbnails.clearCalls).toBe(1);
  expect(button).toHaveProperty("disabled", true);
  expect(status.textContent).toBe("Clearing thumbnail cache…");

  act(() => {
    thumbnails.progress({ status: "idle" });
    finishClear?.(4);
  });
  await waitFor(() =>
    expect(status.textContent).toBe("Cleared cached thumbnails."),
  );
  expect(button).toHaveProperty("disabled", false);

  // A sustained backfill after clearing replaces the cleared confirmation.
  act(() => thumbnails.progress({ done: 1, status: "running", total: 4 }));
  await waitFor(() =>
    expect(status.textContent).toBe("Generating thumbnails: 1 of 4"),
  );
  act(() => thumbnails.progress({ status: "off" }));
  expect(status.textContent).toBe("");

  // A brief no-op scan after clearing an empty cache leaves the message readable.
  thumbnails.clearImpl = async () => {
    thumbnails.progress({ done: 0, status: "running", total: 0 });
    thumbnails.progress({ status: "idle" });
    return 0;
  };
  fireEvent.click(button);
  await waitFor(() =>
    expect(status.textContent).toBe("Thumbnail cache is already empty."),
  );
  await waitMs(TEST_DELAYS.enterMs + 25);
  expect(status.textContent).toBe("Thumbnail cache is already empty.");

  thumbnails.clearImpl = async () => {
    throw new Error("disk busy");
  };
  fireEvent.click(button);
  await waitFor(() =>
    expect(status.textContent).toBe("Could not clear thumbnail cache."),
  );

  // Disabled when no database backend is bound, even with generation turned off.
  act(() => {
    thumbnails.canClear = false;
    thumbnails.enabled = false;
    thumbnails.progress({ status: "off" });
  });
  expect(button).toHaveProperty("disabled", true);
});
