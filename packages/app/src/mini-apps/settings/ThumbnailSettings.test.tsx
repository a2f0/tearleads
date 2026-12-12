import { afterEach, expect, test } from "bun:test";
import type { Thumbnails } from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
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
  backfill: Thumbnails["backfill"] = { status: "idle" };
  private readonly listeners = new Set<() => void>();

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
    run: 1,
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
