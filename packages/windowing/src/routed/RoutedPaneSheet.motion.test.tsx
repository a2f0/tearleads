import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { LauncherNavigationProvider } from "../launcher/LauncherNavigationProvider";
import type { LauncherDefinition } from "../launcher/launcherDefinition";
import { WindowStateProvider } from "../window/WindowStateProvider/WindowStateProvider";
import { RoutedPane } from "./RoutedPane";
import {
  createKeyboardVisibilityStub,
  forceMobileRoutedTier,
  renderRoutedPane,
} from "./routedPane.testUtils";

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const restore of cleanup.reverse()) restore();
  cleanup = [];
});

interface RecordedAnimation {
  cancelled: boolean;
  finish: () => void;
  keyframes: ReadonlyArray<Keyframe>;
  options: KeyframeAnimationOptions | undefined;
}

function stubSheetAnimate(sheet: HTMLElement): RecordedAnimation[] {
  const recorded: RecordedAnimation[] = [];
  const originalAnimate = sheet.animate;
  sheet.animate = ((
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) => {
    const entry: RecordedAnimation = {
      cancelled: false,
      finish: () => {},
      keyframes: Array.isArray(keyframes) ? keyframes : [],
      options: typeof options === "object" ? options : undefined,
    };
    let onfinish: ((ev: AnimationPlaybackEvent) => void) | null = null;
    let oncancel: ((ev: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      cancel() {
        entry.cancelled = true;
        oncancel?.({} as AnimationPlaybackEvent);
      },
      finished: Promise.resolve({} as Animation),
      get oncancel() {
        return oncancel;
      },
      set oncancel(handler: ((ev: AnimationPlaybackEvent) => void) | null) {
        oncancel = handler;
      },
      get onfinish() {
        return onfinish;
      },
      set onfinish(handler: ((ev: AnimationPlaybackEvent) => void) | null) {
        onfinish = handler;
      },
      startTime: null as CSSNumberish | null,
    };
    entry.finish = () => {
      onfinish?.({} as AnimationPlaybackEvent);
    };
    recorded.push(entry);
    return animation as unknown as Animation;
  }) as HTMLElement["animate"];
  cleanup.push(() => {
    sheet.animate = originalAnimate;
  });
  return recorded;
}

function setElementGeometry(
  element: HTMLElement,
  props: { clientHeight?: number; offsetHeight?: number; offsetTop?: number },
): void {
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) {
      Object.defineProperty(element, key, {
        configurable: true,
        value,
      });
    }
  }
}

function mountMobileMotionSheet() {
  cleanup.push(forceMobileRoutedTier());
  const keyboard = createKeyboardVisibilityStub();
  const view = renderRoutedPane({
    subscribeKeyboardVisibility: keyboard.subscribe,
  });
  cleanup.push(() => view.unmount());

  const sheet = view.container.querySelector<HTMLElement>(".routed-pane-sheet");
  const pane = sheet?.parentElement ?? null;
  if (!sheet || !pane) {
    throw new Error("Expected routed pane and launcher sheet.");
  }

  return {
    animations: stubSheetAnimate(sheet),
    keyboard,
    pane,
    sheet,
    view,
  };
}

test("useSheetMotion retargets open and close animations continuously across keyboard shifts", () => {
  const { animations, keyboard, pane, sheet, view } = mountMobileMotionSheet();
  setElementGeometry(pane, { clientHeight: 952 });
  setElementGeometry(sheet, { offsetHeight: 685, offsetTop: 267 });

  // Open the sheet: animates from pane bottom (685px) to 0px.
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  expect(sheet.getAttribute("data-animating")).toBe("true");
  expect(animations).toHaveLength(1);
  expect(animations[0]?.keyframes).toEqual([
    { transform: "translateY(685px)" },
    { transform: "translateY(0px)" },
  ]);

  // Mid-slide, native keyboardWillShow raises the sheet (layoutTop: 267 -> 68)
  // while the live composited transform is at translateY(400px).
  const originalGetComputedStyle = window.getComputedStyle;
  window.getComputedStyle = ((el: Element) => {
    if (el === sheet) {
      return { transform: "matrix(1, 0, 0, 1, 0, 400)" } as CSSStyleDeclaration;
    }
    return originalGetComputedStyle(el);
  }) as typeof window.getComputedStyle;
  cleanup.push(() => {
    window.getComputedStyle = originalGetComputedStyle;
  });

  setElementGeometry(sheet, { offsetHeight: 884, offsetTop: 68 });
  act(() => keyboard.notify(true));

  expect(animations[0]?.cancelled).toBe(true);
  expect(animations).toHaveLength(2);
  // Visual top stays 267 + 400 = 667 -> 68 + 599 = 667 (0px teleport).
  expect(animations[1]?.keyframes).toEqual([
    { transform: "translateY(599px)" },
    { transform: "translateY(0px)" },
  ]);

  // Finish the open animation; data-animating clears.
  act(() => animations[1]?.finish());
  expect(sheet.hasAttribute("data-animating")).toBe(false);

  // Close from the raised state (68px): layout drops to 172px in a 616px pane,
  // so close starts at translateY(-104px) (68px visual top) and exits to 444px.
  setElementGeometry(pane, { clientHeight: 616 });
  setElementGeometry(sheet, { offsetHeight: 444, offsetTop: 172 });
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));

  expect(sheet.getAttribute("data-open")).toBe("false");
  expect(sheet.getAttribute("data-animating")).toBe("true");
  expect(animations).toHaveLength(3);
  expect(animations[2]?.keyframes).toEqual([
    { transform: "translateY(-104px)" },
    { transform: "translateY(444px)" },
  ]);

  act(() => animations[2]?.finish());
  expect(sheet.hasAttribute("data-animating")).toBe(false);
});

test("dismissing with an active search query retargets close to the unfiltered sheet geometry", () => {
  const { animations, keyboard, pane, sheet, view } = mountMobileMotionSheet();
  setElementGeometry(pane, { clientHeight: 850 });
  // Reflect real CSS layout: raised fills down from top 16; unraised heights
  // shrink when tiles are filtered to 1 match and expand when the query clears.
  const tileCount = () =>
    sheet.querySelectorAll(".routed-pane-sheet-tile").length;
  Object.defineProperty(sheet, "offsetHeight", {
    configurable: true,
    get: () => {
      if (sheet.getAttribute("data-keyboard") === "open") {
        return 534;
      }
      return tileCount() === 1 ? 250 : 608;
    },
  });
  Object.defineProperty(sheet, "offsetTop", {
    configurable: true,
    get: () => {
      if (sheet.getAttribute("data-keyboard") === "open") {
        return 16;
      }
      return tileCount() === 1 ? 600 : 242;
    },
  });

  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  act(() => animations.at(-1)?.finish());

  act(() => keyboard.notify(true));
  act(() => animations.at(-1)?.finish());

  const search = view.getByRole("searchbox", { name: "Search apps" });
  fireEvent.change(search, { target: { value: "no" } });
  expect(sheet.querySelectorAll(".routed-pane-sheet-tile")).toHaveLength(1);

  const countBeforeClose = animations.length;
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));

  // Render 1 starts closing on the filtered geometry (offsetTop 600, height 250),
  // then the synchronous query reset renders all tiles (offsetTop 242, height 608)
  // and retargets before paint so the sheet starts at 242 + (-226) = 16 and exits
  // completely past 242 + 608 = 850.
  const closeAnimations = animations.slice(countBeforeClose);
  expect(closeAnimations).toHaveLength(2);
  expect(closeAnimations[0]?.cancelled).toBe(true);
  expect(closeAnimations[1]?.cancelled).toBe(false);
  expect(closeAnimations[1]?.keyframes).toEqual([
    { transform: "translateY(-226px)" },
    { transform: "translateY(608px)" },
  ]);
});

test("reduced motion skips animations and cancels an in-flight slide", () => {
  const { animations, pane, sheet, view } = mountMobileMotionSheet();
  setElementGeometry(pane, { clientHeight: 952 });
  setElementGeometry(sheet, { offsetHeight: 685, offsetTop: 267 });

  let reduced = false;
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      addEventListener: () => {},
      matches: query.includes("prefers-reduced-motion") && reduced,
      media: query,
      removeEventListener: () => {},
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  cleanup.push(() => {
    window.matchMedia = originalMatchMedia;
  });

  // Start an open animation while reduced motion is off, then toggle it on
  // before closing: the in-flight animation is cancelled and no new one starts.
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  expect(animations).toHaveLength(1);
  expect(sheet.getAttribute("data-animating")).toBe("true");

  reduced = true;
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));
  expect(animations[0]?.cancelled).toBe(true);
  expect(animations).toHaveLength(1);
  expect(sheet.hasAttribute("data-animating")).toBe(false);

  // Subsequent open and close with reduced motion enabled never animate.
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));
  expect(animations).toHaveLength(1);
  expect(sheet.hasAttribute("data-animating")).toBe(false);
});

test("opening and closing the launcher sheet does not re-render the active mini-app", () => {
  cleanup.push(forceMobileRoutedTier());
  let renderCount = 0;
  function CountingExplorer() {
    renderCount += 1;
    return <div>Explorer content</div>;
  }
  const launcher: LauncherDefinition<"explorer" | "notes"> = {
    apps: {
      explorer: {
        createComponent: () => CountingExplorer,
        title: "Explorer",
      },
      notes: {
        createComponent: () => () => <div>Notes content</div>,
        title: "Notes",
      },
    },
    homeAppId: "explorer",
    order: ["explorer", "notes"],
  };

  const view = render(
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={launcher}
        mode="routed"
        routing="memory"
      >
        <RoutedPane menuIcon={<svg aria-hidden="true" />} />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );
  cleanup.push(() => view.unmount());

  const initialRenders = renderCount;
  expect(initialRenders).toBeGreaterThan(0);

  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  fireEvent.click(view.getByRole("button", { name: "Close menu" }));
  expect(renderCount).toBe(initialRenders);
});
