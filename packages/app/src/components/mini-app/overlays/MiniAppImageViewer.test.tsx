import { afterEach, expect, test } from "bun:test";
import {
  CurrentWindowProvider,
  type RoutedLayoutTier,
  RoutedPaneOverlayHostProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { MiniAppImageViewer } from "./MiniAppImageViewer";
import { useModalEscapeAndFocusRestore } from "./useModalEscapeAndFocusRestore";

afterEach(cleanup);

function renderViewer(
  overrides: {
    onClose?: (() => void) | undefined;
    onDownload?: (() => void) | undefined;
  } = {},
) {
  const view = render(
    <MiniAppImageViewer
      label="photo.png"
      onClose={overrides.onClose ?? (() => undefined)}
      onDownload={overrides.onDownload}
      url="blob:photo"
    />,
  );
  const image = view.getByAltText("photo.png");
  const stage = image.parentElement;
  if (!stage) {
    throw new Error("expected the image to be mounted inside the stage");
  }

  return { image, stage, view };
}

// One press-and-release of a pointer, held still. Two of these in quick
// succession are what the viewer reads as a double-tap / double-click.
function tap(
  stage: HTMLElement,
  input: { pointerId: number; pointerType?: string; timeStamp: number },
) {
  const event = {
    clientX: 10,
    clientY: 10,
    pointerId: input.pointerId,
    pointerType: input.pointerType ?? "touch",
    timeStamp: input.timeStamp,
  };
  fireEvent.pointerDown(stage, event);
  fireEvent.pointerUp(stage, event);
}

test("the viewer shows only the image and its toolbar", () => {
  const { image, view } = renderViewer();

  // Portalled to <body>, so it covers the app rather than sitting in the pane.
  expect(image.closest(".mini-app-image-viewer")?.parentElement).toBe(
    document.body,
  );
  expect(image.getAttribute("src")).toBe("blob:photo");
  expect(view.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
  // The stage claims touch gestures instead of letting the page pinch-zoom.
  expect(
    image.parentElement?.classList.contains("mini-app-image-viewer-stage"),
  ).toBe(true);
});

function renderWindowedViewer(
  suppressToolbar: () => () => void = () => () => undefined,
) {
  const overlayHost = document.createElement("div");
  overlayHost.className = "window-sidebar-content";
  document.body.append(overlayHost);

  const view = render(
    <CurrentWindowProvider
      close={() => undefined}
      id="window-1"
      overlayHost={overlayHost}
      showStatusMessage={() => undefined}
      suppressToolbar={suppressToolbar}
    >
      <MiniAppImageViewer
        label="photo.png"
        onClose={() => undefined}
        url="blob:photo"
      />
    </CurrentWindowProvider>,
  );

  return { overlayHost, view };
}

test("a window hosts the viewer inside its own bounds", () => {
  const { overlayHost, view } = renderWindowedViewer();

  try {
    const viewer = view.getByRole("dialog");
    expect(viewer.parentElement).toBe(overlayHost);
    expect(viewer.getAttribute("aria-modal")).toBeNull();
    expect(viewer.classList.contains("mini-app-image-viewer--windowed")).toBe(
      true,
    );
  } finally {
    overlayHost.remove();
  }
});

function routedViewer(pane: HTMLElement, tier: RoutedLayoutTier) {
  return (
    <RoutedPaneOverlayHostProvider value={{ host: pane, tier }}>
      <MiniAppImageViewer
        label="photo.png"
        onClose={() => undefined}
        url="blob:photo"
      />
    </RoutedPaneOverlayHostProvider>
  );
}

function renderRoutedViewer(tier: RoutedLayoutTier) {
  const pane = document.createElement("div");
  pane.className = "routed-pane-main";
  document.body.append(pane);

  return { pane, view: render(routedViewer(pane, tier)) };
}

// The tablet/iPad shell keeps its rail, app bar, and tree sidebar on screen, so
// the viewer belongs in the content pane beside them — the same pane the note
// attachment preview fills — instead of over the whole app.
test("the routed tablet shell hosts the viewer inside its content pane", () => {
  const { pane, view } = renderRoutedViewer("tablet");

  try {
    const viewer = view.getByRole("dialog");
    expect(viewer.parentElement).toBe(pane);
    expect(viewer.classList.contains("mini-app-image-viewer--pane")).toBe(true);
    // Still modal: it covers the pane's own content, which nothing marks inert.
    expect(viewer.getAttribute("aria-modal")).toBe("true");
    expect(viewer.classList.contains("mini-app-image-viewer--windowed")).toBe(
      false,
    );
  } finally {
    pane.remove();
  }
});

// A phone has nothing beside the content to preserve and the least room to
// spare: there the viewer still takes the viewport.
test("a phone keeps the viewer on the whole viewport", () => {
  const { pane, view } = renderRoutedViewer("mobile");

  try {
    const viewer = view.getByRole("dialog");
    expect(viewer.parentElement).toBe(document.body);
    expect(viewer.classList.contains("mini-app-image-viewer--pane")).toBe(
      false,
    );
    expect(viewer.getAttribute("aria-modal")).toBe("true");
  } finally {
    pane.remove();
  }
});

// Turning a phone to landscape crosses the 760px tier line, which moves the
// portal from <body> into the pane. Moving a portal remounts its subtree, so the
// stage node the viewer measures and listens on is replaced — the surface has to
// be rebuilt around the new one, or its ResizeObserver and wheel listener stay
// bound to the detached node and the measured viewport sticks at zero.
test("crossing the tier line rebuilds the viewer on its new host", () => {
  const pane = document.createElement("div");
  pane.className = "routed-pane-main";
  document.body.append(pane);

  try {
    const view = render(routedViewer(pane, "mobile"));
    const screenStage = view.getByRole("application");
    expect(screenStage.closest(".mini-app-image-viewer")?.parentElement).toBe(
      document.body,
    );

    view.rerender(routedViewer(pane, "tablet"));

    const paneStage = view.getByRole("application");
    expect(paneStage.closest(".mini-app-image-viewer")?.parentElement).toBe(
      pane,
    );
    // A relocated portal would have carried the original stage node across and
    // left every listener bound to it; a rebuilt surface has a fresh one.
    expect(paneStage).not.toBe(screenStage);
    expect(screenStage.isConnected).toBe(false);
  } finally {
    pane.remove();
  }
});

// Why the routed pane is programmatically focusable (RoutedPane.tsx). The
// control that opened a viewer is often gone by the time it closes — a row the
// host re-rendered away, a suppressed toolbar action — and focus has to land
// somewhere inside the surface the overlay covered rather than on <body>, where
// Tab would resume from the top of the page.
test("closing over a vanished opener lands focus on the host pane", () => {
  const pane = document.createElement("div");
  pane.className = "routed-pane-main";
  pane.tabIndex = -1;
  document.body.append(pane);
  const opener = document.createElement("button");
  pane.append(opener);
  opener.focus();

  try {
    const view = render(routedViewer(pane, "tablet"));
    opener.remove();
    view.unmount();

    expect(document.activeElement).toBe(pane);
  } finally {
    pane.remove();
  }
});

// The viewer's own toolbar carries the zoom controls; the window's row would
// otherwise stack straight above it as a second toolbar for the same surface.
test("a windowed viewer stands the window's toolbar down until it closes", () => {
  let suppressions = 0;
  const { overlayHost, view } = renderWindowedViewer(() => {
    suppressions += 1;
    return () => {
      suppressions -= 1;
    };
  });

  try {
    expect(suppressions).toBe(1);
    view.unmount();
    expect(suppressions).toBe(0);
  } finally {
    overlayHost.remove();
  }
});

test("Escape closes only the viewer that owns focus", () => {
  let firstCloses = 0;
  let secondCloses = 0;
  render(
    <>
      <MiniAppImageViewer
        label="first.png"
        onClose={() => {
          firstCloses += 1;
        }}
        url="blob:first"
      />
      <MiniAppImageViewer
        label="second.png"
        onClose={() => {
          secondCloses += 1;
        }}
        url="blob:second"
      />
    </>,
  );

  fireEvent.keyDown(document, { key: "Escape" });
  expect(firstCloses).toBe(0);
  expect(secondCloses).toBe(1);
});

test("Escape still closes after interacting with the image stage", () => {
  let closes = 0;
  const { stage } = renderViewer({
    onClose: () => {
      closes += 1;
    },
  });

  fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "mouse" });
  expect(document.activeElement).toBe(stage.closest("[role=dialog]"));
  fireEvent.keyDown(document, { key: "Escape" });

  expect(closes).toBe(1);
});

test("the image's name labels the dialog without a visible subheader", () => {
  const { view } = renderViewer();

  const toolbar = view.getByRole("toolbar");
  expect(
    Array.from(toolbar.children).every((child) => child.tagName === "BUTTON"),
  ).toBe(true);
  expect(view.queryByText("photo.png")).toBeNull();
  expect(view.getByRole("dialog").getAttribute("aria-label")).toBe("photo.png");
});

test("close is reachable from the toolbar and from Escape", () => {
  let closes = 0;
  const { view } = renderViewer({
    onClose: () => {
      closes += 1;
    },
  });

  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(closes).toBe(1);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(closes).toBe(2);
});

test("download appears in the toolbar only when the host offers it", () => {
  let downloads = 0;
  const withDownload = renderViewer({
    onDownload: () => {
      downloads += 1;
    },
  });

  fireEvent.click(withDownload.view.getByRole("button", { name: "Download" }));
  expect(downloads).toBe(1);

  cleanup();
  const withoutDownload = renderViewer();
  expect(
    withoutDownload.view.queryByRole("button", { name: "Download" }),
  ).toBeNull();
});

test("a double-click zooms in and the next one returns to fit", () => {
  const { image, stage } = renderViewer();

  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");

  tap(stage, { pointerId: 1, pointerType: "mouse", timeStamp: 0 });
  tap(stage, { pointerId: 1, pointerType: "mouse", timeStamp: 100 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(3)");

  tap(stage, { pointerId: 1, pointerType: "mouse", timeStamp: 400 });
  tap(stage, { pointerId: 1, pointerType: "mouse", timeStamp: 500 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");
});

// A touch browser synthesizes `dblclick` after two taps. The stage handles the
// taps itself and leaves that event unhandled, so the zoom the double-tap just
// applied survives instead of being toggled straight back off.
test("a synthesized double-click after a double-tap changes nothing", () => {
  const { image, stage } = renderViewer();

  tap(stage, { pointerId: 1, timeStamp: 0 });
  tap(stage, { pointerId: 1, timeStamp: 120 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(3)");

  fireEvent.doubleClick(stage, { clientX: 10, clientY: 10 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(3)");
});

test("a wheel scroll zooms the image", () => {
  const { image, stage } = renderViewer();

  fireEvent.wheel(stage, { clientX: 40, clientY: 60, deltaY: -400 });
  const zoomedIn = Number(
    /scale\(([\d.]+)\)/.exec(image.style.transform)?.[1] ?? "1",
  );
  expect(zoomedIn).toBeGreaterThan(1);

  // Scrolling back the other way returns to the fitted view (clamped at 1).
  fireEvent.wheel(stage, { clientX: 40, clientY: 60, deltaY: 4000 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");
});

test("the zoom controls track what the current view allows", () => {
  const { stage, view } = renderViewer();
  const zoomOut = view.getByRole("button", { name: "Zoom out" });
  const fit = view.getByRole("button", { name: "Fit to screen" });

  // Nothing to undo at the fitted view.
  expect((zoomOut as HTMLButtonElement).disabled).toBe(true);
  expect((fit as HTMLButtonElement).disabled).toBe(true);

  tap(stage, { pointerId: 1, timeStamp: 0 });
  tap(stage, { pointerId: 1, timeStamp: 120 });
  expect((zoomOut as HTMLButtonElement).disabled).toBe(false);
  expect((fit as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(fit);
  expect(view.getByAltText("photo.png").style.transform).toBe(
    "translate(0px, 0px) scale(1)",
  );
});

test("a pinch does not leave a tap behind for the next one to pair with", () => {
  const { image, stage } = renderViewer();
  const touch = (pointerId: number, timeStamp: number) => ({
    clientX: 10,
    clientY: 10,
    pointerId,
    pointerType: "touch",
    timeStamp,
  });

  // A two-finger pinch whose anchoring finger lifts within the tap slop of where
  // it landed. Neither release is a tap, so the single tap right after it has no
  // partner and must not toggle the zoom.
  fireEvent.pointerDown(stage, touch(1, 0));
  fireEvent.pointerDown(stage, touch(2, 10));
  fireEvent.pointerUp(stage, touch(2, 40));
  fireEvent.pointerUp(stage, touch(1, 50));
  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");

  tap(stage, { pointerId: 3, timeStamp: 100 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");
});

test("a double-tap zooms the point it lands on", () => {
  const { image, stage } = renderViewer();

  tap(stage, { pointerId: 1, timeStamp: 0 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(1)");

  tap(stage, { pointerId: 1, timeStamp: 120 });
  expect(image.style.transform).toBe("translate(0px, 0px) scale(3)");
});

function dispatchTab(shiftKey = false): boolean {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
    shiftKey,
  });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

test("modal image viewer traps Tab across screen and pane hosts, yields to modals, and skips windowed mode", () => {
  // Screen host: wraps inside enabled toolbar buttons and recovers from document.body.
  const { view } = renderViewer({ onDownload: () => undefined });
  const zoomIn = view.getByRole("button", { name: "Zoom in" });
  const close = view.getByRole("button", { name: "Close" });
  expect(document.activeElement).toBe(close);
  expect(dispatchTab()).toBe(true);
  expect(document.activeElement).toBe(zoomIn);
  expect(dispatchTab(true)).toBe(true);
  expect(document.activeElement).toBe(close);
  close.blur();
  expect(dispatchTab()).toBe(true);
  expect(document.activeElement).toBe(zoomIn);

  // Screen host yields body-fallback Tab when a registered modal is open.
  cleanup();
  function ModalOverViewer() {
    const buttonRef = useRef<HTMLButtonElement>(null);
    useModalEscapeAndFocusRestore(() => undefined, buttonRef);
    const props = {
      label: "photo.png",
      onClose: () => undefined,
      url: "blob:photo",
    };
    return (
      <>
        <MiniAppImageViewer {...props} />
        <div aria-modal="true" role="dialog">
          <button ref={buttonRef} type="button">
            Modal action
          </button>
        </div>
      </>
    );
  }
  const layered = render(<ModalOverViewer />);
  (document.activeElement as HTMLElement | null)?.blur();
  expect(dispatchTab()).toBe(true);
  expect(document.activeElement).toBe(
    layered.getByRole("button", { name: "Modal action" }),
  );

  // Pane host (tablet) traps inside viewer only; windowed host stays non-modal.
  cleanup();
  const navRail = document.createElement("button");
  document.body.append(navRail);
  const { pane, view: paneView } = renderRoutedViewer("tablet");
  try {
    expect(dispatchTab()).toBe(true);
    expect(document.activeElement).toBe(
      paneView.getByRole("button", { name: "Zoom in" }),
    );
    navRail.focus();
    expect(dispatchTab()).toBe(false);
    expect(document.activeElement).toBe(navRail);
  } finally {
    pane.remove();
    navRail.remove();
  }
  cleanup();
  const { overlayHost } = renderWindowedViewer();
  expect(dispatchTab()).toBe(false);
  overlayHost.remove();
});
