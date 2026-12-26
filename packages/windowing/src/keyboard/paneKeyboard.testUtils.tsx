import { expect } from "bun:test";
import {
  act,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { type ComponentType, useMemo } from "react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { RoutedPane, type RoutedPaneProps } from "../routed/RoutedPane";
import {
  createLauncherWithOverrides,
  type ForcedRoutedTier,
  renderTieredRoutedPane,
  TEST_LAUNCHER,
} from "../routed/routedPane.testUtils";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "../window/WindowSidebarContext";
import { WindowStateProvider } from "../window/WindowStateProvider";
import {
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_ITEM_ATTR,
  KEYBOARD_PANE_PRIMARY_ATTR,
} from "./paneNavigation";

export interface CompositeItemSpec {
  readonly key: string;
  readonly label: string;
  readonly tabIndex?: number | undefined;
}

export function PrimaryComposite({
  items,
}: {
  items: ReadonlyArray<CompositeItemSpec>;
}) {
  return (
    <div
      {...{
        [KEYBOARD_COMPOSITE_ATTR]: "true",
        [KEYBOARD_PANE_PRIMARY_ATTR]: "true",
      }}
    >
      {items.map((item, index) => (
        <button
          key={item.key}
          {...{ [KEYBOARD_ITEM_ATTR]: item.key }}
          tabIndex={item.tabIndex ?? (index === 0 ? 0 : -1)}
          type="button"
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function usePrimarySidebar(
  items: ReadonlyArray<CompositeItemSpec>,
): void {
  const { setSidebar } = useWindowSidebar();
  const sidebar = useMemo(() => <PrimaryComposite items={items} />, [items]);
  useRegisteredWindowSidebar({ setSidebar, sidebar });
}

export function openExpandedTabletRail(
  overrides: Record<string, ComponentType> = {},
  tier: ForcedRoutedTier = "tablet",
): { restore: () => void; view: RenderResult } {
  const definition =
    Object.keys(overrides).length > 0
      ? createLauncherWithOverrides(overrides)
      : TEST_LAUNCHER;
  const mounted = renderTieredRoutedPane(tier, {}, definition);
  try {
    fireEvent.click(
      mounted.view.getByRole("button", { name: "Expand navigation rail" }),
    );
  } catch (error) {
    mounted.restore();
    throw error;
  }
  return mounted;
}

export function renderMemoryRoutedPane(
  definition: LauncherDefinition = TEST_LAUNCHER,
  props: Partial<RoutedPaneProps> = {},
): RenderResult {
  return render(
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={definition}
        mode="routed"
        routing="memory"
      >
        <RoutedPane menuIcon={<svg aria-hidden="true" />} {...props} />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );
}

export function focusAndExpectTab(
  target: HTMLElement,
  options: {
    native?: boolean;
    nextFocus?: HTMLElement;
    shiftKey?: boolean;
  },
): void {
  act(() => target.focus());
  const eventInit = options.shiftKey
    ? { key: "Tab", shiftKey: true }
    : { key: "Tab" };
  expect(fireEvent.keyDown(target, eventInit)).toBe(options.native ?? false);
  if (options.nextFocus) {
    expect(document.activeElement).toBe(options.nextFocus);
  }
}
