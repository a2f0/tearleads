import { expect, test } from "bun:test";
import {
  fireEvent,
  type RenderResult,
  render,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { isolateAppShell, windowTitles } from "../test/helpers/appShell";
import {
  createTestAppHostConfig,
  pinWindowedSystemMonitors,
} from "../test/helpers/appTestHostConfig";
import { setHappyDomUrl } from "../test/helpers/pane/happyDomUrlGuard";
import { App } from "./App";
import { systemMonitorModeStorageKey } from "./mini-apps/system-monitor/systemMonitorMode";

const MODE_KEY = systemMonitorModeStorageKey("left");

isolateAppShell();

function shownPane(view: RenderResult): Element | null {
  return view.container.querySelector(".pane-left:not(.pane-hidden)");
}

/** The pinned monitor's status, not the Status tab of a window. */
function desktopMonitor(pane: Element | null): Element | null {
  return pane?.querySelector(".pane-main > .pane-content") ?? null;
}

// The desktop has room for the status and the log. A tab that this user cannot
// see opens as the log.
for (const { address, windows } of [
  { address: "security", windows: ["Explorer", "System Monitor"] },
  { address: "status", windows: ["Explorer"] },
  { address: "logs", windows: ["Explorer"] },
  { address: "feature-flags", windows: ["Explorer"] },
]) {
  const opensWindow = windows.length > 1;
  const verb = opensWindow ? "unpins" : "keeps";
  for (const arrival of ["entry", "history step"] as const) {
    test(`the address of ${address} ${verb} a pinned System Monitor on ${arrival}`, async () => {
      const url = `http://localhost/app/system-monitor/${address}`;
      setHappyDomUrl(arrival === "entry" ? url : "http://localhost/");
      pinWindowedSystemMonitors();
      const view = render(<App hostConfig={createTestAppHostConfig()} />);
      const pane = shownPane(view);
      if (arrival === "history step") {
        expect(windowTitles(pane)).toEqual(["Explorer"]);
        setHappyDomUrl(url);
        fireEvent.popState(window);
      }

      expect(windowTitles(pane)).toEqual(windows);
      expect(desktopMonitor(pane) === null).toBe(opensWindow);
      expect(localStorage.getItem(MODE_KEY)).toBe(
        opensWindow ? "windowed" : "pinned",
      );
      if (opensWindow) {
        const tab = await view.findByRole("tab", { name: "Security" });
        expect(tab.getAttribute("aria-selected")).toBe("true");
      }
      view.unmount();
    });
  }
}

test("a monitor that an address unpinned starts unpinned the next time", () => {
  setHappyDomUrl("http://localhost/app/system-monitor/security");
  pinWindowedSystemMonitors();
  render(<App hostConfig={createTestAppHostConfig()} />).unmount();

  setHappyDomUrl("http://localhost/");
  const view = render(<App hostConfig={createTestAppHostConfig()} />);
  const pane = shownPane(view);
  expect(windowTitles(pane)).toEqual(["Explorer"]);
  expect(desktopMonitor(pane)).toBeNull();
  view.unmount();
});

// Strict mode opens, closes, and opens each window's effects as it mounts.
test("strict mode places the monitor in the same way, and can pin it", async () => {
  pinWindowedSystemMonitors();
  const open = (address: string) => {
    setHappyDomUrl(`http://localhost/app/system-monitor/${address}`);
    fireEvent.popState(window);
  };
  const view = render(
    <StrictMode>
      <App hostConfig={createTestAppHostConfig()} />
    </StrictMode>,
  );
  const pane = shownPane(view);
  const expectPinned = () => {
    expect(windowTitles(pane)).toEqual(["Explorer"]);
    expect(desktopMonitor(pane)).not.toBeNull();
  };
  const expectWindow = async (name: string) => {
    expect(windowTitles(pane)).toEqual(["Explorer", "System Monitor"]);
    expect(desktopMonitor(pane)).toBeNull();
    const tab = await view.findByRole("tab", { name });
    expect(tab.getAttribute("aria-selected")).toBe("true");
  };

  open("status");
  expectPinned();
  open("security");
  await expectWindow("Security");
  fireEvent.click(view.getByRole("button", { name: "Pin to Desktop" }));
  expectPinned();
  open("security");
  await expectWindow("Security");
  // A window opened while the monitor is not pinned.
  fireEvent.click(
    within(
      await view.findByRole("region", { name: "System Monitor" }),
    ).getByRole("button", { name: "Close window" }),
  );
  open("status");
  await expectWindow("Status");
  view.unmount();
});

test("the routed shell shows Security and keeps the monitor pinned", async () => {
  setHappyDomUrl("http://localhost/app/system-monitor/security");
  pinWindowedSystemMonitors();
  const view = render(
    <App hostConfig={createTestAppHostConfig({ navigationMode: "routed" })} />,
  );

  const tab = await view.findByRole("tab", { name: "Security" });
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(localStorage.getItem(MODE_KEY)).toBe("pinned");
  view.unmount();
});
