import { afterEach, expect, test } from "bun:test";
import { KeyboardShortcutsButton } from "@tearleads/windowing";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createTestIconPack } from "../components/icons/iconPack.testFixtures";
import { PHOSPHOR_ICON_PACK } from "../components/icons/packs/phosphor/phosphorPack";
import { TrashIcon } from "../components/icons/themedIcons";
import { IconPackSettings } from "../mini-apps/settings/IconPackSettings";
import { IconPackProvider } from "./IconPackProvider";

const CHOICE_KEY = "tearleads.iconPack.choice";
const TEST_PACK = createTestIconPack();
const PACKS = [PHOSPHOR_ICON_PACK, TEST_PACK];

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(CHOICE_KEY);
});

function renderWithPacks(packs = PACKS) {
  return render(
    <IconPackProvider packs={packs}>
      <IconPackSettings />
      <span data-testid="themed">
        <TrashIcon />
      </span>
      <KeyboardShortcutsButton shortcutKey={null} />
    </IconPackProvider>,
  );
}

function themedPack(view: ReturnType<typeof render>) {
  return view
    .getByTestId("themed")
    .querySelector("svg")
    ?.getAttribute("data-pack");
}

function chromePack(view: ReturnType<typeof render>) {
  return view
    .getByRole("button", { name: "Keyboard shortcuts" })
    .querySelector("svg")
    ?.getAttribute("data-pack");
}

test("draws with the first pack until the user picks another, then persists the pick", () => {
  const view = renderWithPacks();
  expect(themedPack(view)).toBeNull();
  expect(chromePack(view)).toBeNull();
  expect(
    (view.getByRole("radio", { name: "Phosphor" }) as HTMLInputElement).checked,
  ).toBe(true);
  expect(globalThis.localStorage.getItem(CHOICE_KEY)).toBeNull();

  act(() => {
    fireEvent.click(view.getByRole("radio", { name: TEST_PACK.label }));
  });

  expect(themedPack(view)).toBe("test");
  expect(chromePack(view)).toBe("test");
  expect(globalThis.localStorage.getItem(CHOICE_KEY)).toBe("test");
});

test("restores a stored pick, and ignores one no installed pack has", () => {
  globalThis.localStorage.setItem(CHOICE_KEY, "test");
  const restored = renderWithPacks();
  expect(themedPack(restored)).toBe("test");
  restored.unmount();

  globalThis.localStorage.setItem(CHOICE_KEY, "uninstalled");
  const fallback = renderWithPacks();
  expect(themedPack(fallback)).toBeNull();
});

test("hides the Settings choice while only one pack is installed", () => {
  const view = renderWithPacks([PHOSPHOR_ICON_PACK]);
  expect(view.queryByRole("group", { name: "Icons" })).toBeNull();
  expect(view.queryByRole("radio")).toBeNull();
});
