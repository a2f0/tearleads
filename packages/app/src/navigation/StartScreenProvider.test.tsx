import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StartScreenSettings } from "../mini-apps/settings/StartScreenSettings";
import {
  START_SCREEN_STORAGE_KEY,
  StartScreenProvider,
  useStartScreen,
} from "./StartScreenProvider";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(START_SCREEN_STORAGE_KEY);
});

function StartAppProbe() {
  return <output>{useStartScreen().startAppId}</output>;
}

function renderSettings() {
  return render(
    <StartScreenProvider>
      <StartScreenSettings />
      <StartAppProbe />
    </StartScreenProvider>,
  );
}

function checkedChoice(view: ReturnType<typeof render>) {
  return view
    .getAllByRole("radio")
    .filter((radio) => (radio as HTMLInputElement).checked)
    .map((radio) => radio.getAttribute("value"));
}

test("starts on Explorer until the user picks another, then persists the pick", () => {
  const view = renderSettings();
  expect(
    view.getAllByRole("radio").map((radio) => radio.parentElement?.textContent),
  ).toEqual(["Favorites", "Explorer", "Search"]);
  expect(checkedChoice(view)).toEqual(["explorer"]);
  expect(view.getByRole("status").textContent).toBe("explorer");
  expect(globalThis.localStorage.getItem(START_SCREEN_STORAGE_KEY)).toBeNull();

  act(() => {
    fireEvent.click(view.getByRole("radio", { name: "Search" }));
  });

  expect(checkedChoice(view)).toEqual(["search"]);
  expect(view.getByRole("status").textContent).toBe("search");
  expect(globalThis.localStorage.getItem(START_SCREEN_STORAGE_KEY)).toBe(
    "search",
  );
});

test("restores a stored pick, and ignores one that is not a start screen", () => {
  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "favorites");
  const restored = renderSettings();
  expect(checkedChoice(restored)).toEqual(["favorites"]);
  restored.unmount();

  globalThis.localStorage.setItem(START_SCREEN_STORAGE_KEY, "notes");
  const fallback = renderSettings();
  expect(checkedChoice(fallback)).toEqual(["explorer"]);
});

test("outside a provider the launcher starts on Explorer", () => {
  const view = render(<StartAppProbe />);
  expect(view.getByRole("status").textContent).toBe("explorer");
});
