import { expect, jest, test } from "bun:test";
import {
  useWindowActions,
  useWindowStateData,
  Window,
  WindowStateProvider,
} from "@tearleads/windowing";
import { act, fireEvent, render } from "@testing-library/react";
import { useEffect } from "react";
import { installClipboard } from "../../../../test/helpers/clipboard";
import { undoAfterEach } from "../../../../test/helpers/undoAfterEach";
import { useSystemMonitorCopyReportAction } from "./useSystemMonitorCopyReportAction";

const restores = undoAfterEach();

function ReportWindow() {
  useSystemMonitorCopyReportAction(() => "the report");
  return <p>Monitor</p>;
}

function Desktop() {
  const { windows } = useWindowStateData();
  const { create } = useWindowActions();
  useEffect(() => {
    create("Monitor", 0, 0, ReportWindow);
  }, [create]);
  return windows.map(({ id }) => <Window key={id} windowId={id} />);
}

/** Opens the window and clicks Copy, with the clipboard that was installed. */
async function copyReport() {
  jest.useFakeTimers();
  restores.push(() => {
    jest.useRealTimers();
  });
  const view = render(
    <WindowStateProvider>
      <Desktop />
    </WindowStateProvider>,
  );
  await act(() => jest.advanceTimersByTimeAsync(50));
  const button = view.getByRole("button", { name: "Copy report for support" });
  const before = button.innerHTML;
  fireEvent.click(button);
  await act(() => jest.advanceTimersByTimeAsync(0));
  return {
    isMarked: () => button.innerHTML !== before,
    status: () => view.queryByRole("status")?.textContent ?? "",
  };
}

test("a copied report is marked for a moment", async () => {
  const writes: string[] = [];
  installClipboard(restores, {
    writeText: async (value) => {
      writes.push(value);
    },
  });
  const copy = await copyReport();

  expect(writes).toEqual(["the report"]);
  expect(copy.isMarked()).toBe(true);
  expect(copy.status()).toBe("Successfully copied to clipboard");
  await act(() => jest.advanceTimersByTimeAsync(1_200));
  expect(copy.isMarked()).toBe(false);
});

test.each([
  ["denies the write", { writeText: () => Promise.reject(new Error("no")) }],
  ["is missing", undefined],
])("nothing is said when the clipboard %s", async (_, clipboard) => {
  installClipboard(restores, clipboard);
  const copy = await copyReport();

  expect(copy.isMarked()).toBe(false);
  expect(copy.status()).toBe("");
});
