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

test("the switch saves the device's choice and applies it", () => {
  const thumbnails = new FakeThumbnails();
  const view = render(<ThumbnailSettingsPanel thumbnails={thumbnails} />);
  const toggle = view.getByRole("switch", { name: "Generate thumbnails" });
  expect(toggle).toHaveProperty("checked", true);
  expect(toggle.getAttribute("aria-describedby")).toBeTruthy();

  fireEvent.click(toggle);
  expect(thumbnails.enabled).toBe(false);
  expect(globalThis.localStorage.getItem(THUMBNAILS_STORAGE_KEY)).toBe(
    "disabled",
  );
  expect(toggle).toHaveProperty("checked", false);
});

test("a running backfill shows its progress, never past its total", () => {
  const thumbnails = new FakeThumbnails();
  const view = render(<ThumbnailSettingsPanel thumbnails={thumbnails} />);
  expect(view.queryByRole("status")).toBeNull();

  const running = (done: number, total: number): Thumbnails["backfill"] => ({
    done,
    status: "running",
    total,
  });
  act(() => thumbnails.progress(running(0, 0)));
  expect(view.getByRole("status").textContent).toBe(
    "Checking for attachments without thumbnails…",
  );
  act(() => thumbnails.progress(running(3, 10)));
  expect(view.getByRole("status").textContent).toBe(
    "Generating thumbnails: 3 of 10",
  );
  act(() => thumbnails.progress(running(12, 10)));
  expect(view.getByRole("status").textContent).toBe(
    "Generating thumbnails: 10 of 10",
  );
  act(() => thumbnails.progress({ status: "idle" }));
  expect(view.queryByRole("status")).toBeNull();
});

test("clearing the thumbnail cache disables while running and reports outcome", async () => {
  const thumbnails = new FakeThumbnails();
  let finishClear: ((count: number) => void) | null = null;
  thumbnails.clearImpl = () =>
    new Promise<number>((resolve) => {
      finishClear = resolve;
    });

  const view = render(<ThumbnailSettingsPanel thumbnails={thumbnails} />);
  const button = view.getByRole("button", { name: "Clear thumbnail cache" });
  expect(button).toHaveProperty("disabled", false);

  fireEvent.click(button);
  expect(thumbnails.clearCalls).toBe(1);
  expect(button).toHaveProperty("disabled", true);
  expect(view.getByRole("status").textContent).toBe(
    "Clearing thumbnail cache…",
  );

  act(() => finishClear?.(4));
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toBe(
      "Cleared cached thumbnails.",
    ),
  );
  expect(button).toHaveProperty("disabled", false);

  thumbnails.clearImpl = async () => 0;
  fireEvent.click(button);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toBe(
      "Thumbnail cache is already empty.",
    ),
  );

  thumbnails.clearImpl = async () => {
    throw new Error("disk busy");
  };
  fireEvent.click(button);
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toBe(
      "Could not clear thumbnail cache.",
    ),
  );

  // Disabled when no database backend is bound, even with generation turned off.
  act(() => {
    thumbnails.canClear = false;
    thumbnails.enabled = false;
    thumbnails.progress({ status: "off" });
  });
  expect(button).toHaveProperty("disabled", true);
});
