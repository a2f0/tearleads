import { fireEvent, type RenderResult, render } from "@testing-library/react";
import {
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import { stubLayout } from "./layout.testUtils";
import { Window } from "./Window";
import {
  useWindowActions,
  useWindowStateData,
  type WindowCreateOptions,
  WindowStateProvider,
} from "./WindowStateProvider";

export type TestWindowProps = Omit<ComponentProps<typeof Window>, "windowId">;

export function RenderedWindows(windowProps: TestWindowProps) {
  const { windows } = useWindowStateData();
  return (
    <>
      {windows.map((entry) => (
        <Window key={entry.id} {...windowProps} windowId={entry.id} />
      ))}
    </>
  );
}

export interface WindowSeedSpec {
  readonly content?: ComponentType | undefined;
  readonly options?: WindowCreateOptions | undefined;
  readonly title: string;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
}

function SeededWindows({
  specs,
  windowProps,
  wrapSurface,
}: {
  specs: ReadonlyArray<WindowSeedSpec>;
  windowProps?: TestWindowProps | undefined;
  wrapSurface?: ((children: ReactNode) => ReactNode) | undefined;
}) {
  const { create } = useWindowActions();

  useEffect(() => {
    for (const spec of specs) {
      create(spec.title, spec.x ?? 0, spec.y ?? 0, spec.content, spec.options);
    }
  }, [create, specs]);

  const rendered = <RenderedWindows {...windowProps} />;
  return wrapSurface ? wrapSurface(rendered) : rendered;
}

export function renderSeededWindows(
  specs: ReadonlyArray<WindowSeedSpec>,
  options: {
    windowProps?: TestWindowProps | undefined;
    wrapSurface?: ((children: ReactNode) => ReactNode) | undefined;
  } = {},
): RenderResult {
  return render(
    <WindowStateProvider>
      <SeededWindows
        specs={specs}
        windowProps={options.windowProps}
        wrapSurface={options.wrapSurface}
      />
    </WindowStateProvider>,
  );
}

export function renderSingleWindow(
  title: string,
  content?: ComponentType,
  options?: {
    createOptions?: WindowCreateOptions | undefined;
    windowProps?: TestWindowProps | undefined;
    wrapSurface?: ((children: ReactNode) => ReactNode) | undefined;
  },
): RenderResult {
  return renderSeededWindows(
    [{ content, options: options?.createOptions, title }],
    {
      windowProps: options?.windowProps,
      wrapSurface: options?.wrapSurface,
    },
  );
}

// A desktop for geometry and accessibility tests: buttons that drive the window
// state, the windows themselves, and a probe that prints the committed geometry.

export function GeometryProbe() {
  const { windows } = useWindowStateData();
  const entry = windows[0];
  return (
    <output aria-label="committed geometry">
      {entry
        ? JSON.stringify({ position: entry.position, size: entry.size })
        : ""}
    </output>
  );
}

function NotesContent() {
  return <p>notes</p>;
}

export function DesktopHarness({
  content = NotesContent,
  options,
}: {
  content?: ComponentType | undefined;
  options: WindowCreateOptions;
}) {
  const { windows } = useWindowStateData();
  const {
    bringToFront,
    create,
    minimize,
    restore,
    setGeometry,
    toggleMaximize,
  } = useWindowActions();
  const [desktopShown, setDesktopShown] = useState(true);
  const first = windows[0];

  return (
    <>
      <button
        type="button"
        onClick={() => create("Notes", 0, 0, content, options)}
      >
        Open notes
      </button>
      <button
        type="button"
        onClick={() =>
          first &&
          setGeometry(first.id, {
            position: { x: 500, y: 0 },
            size: { height: 100, width: 200 },
          })
        }
      >
        Restore layout
      </button>
      <button
        type="button"
        onClick={() =>
          first &&
          setGeometry(first.id, { position: first.position ?? { x: 0, y: 0 } })
        }
      >
        Clear size
      </button>
      <button type="button" onClick={() => first && minimize(first.id)}>
        Minimize notes
      </button>
      <button type="button" onClick={() => first && restore(first.id)}>
        Restore notes
      </button>
      <button type="button" onClick={() => first && toggleMaximize(first.id)}>
        Toggle maximize
      </button>
      <button
        type="button"
        onClick={() =>
          first && setGeometry(first.id, { position: { x: 300, y: 200 } })
        }
      >
        Move notes
      </button>
      <button type="button" onClick={() => setDesktopShown((shown) => !shown)}>
        Toggle desktop
      </button>
      <button type="button" onClick={() => first && bringToFront(first.id)}>
        Raise first notes
      </button>
      <div data-testid="surface">{desktopShown && <RenderedWindows />}</div>
    </>
  );
}

// The surface gets its size before the window opens, so the window's first
// layout clamps against it.
export function renderDesktop(
  options: WindowCreateOptions = {},
  content?: ComponentType,
): {
  view: RenderResult;
  windowRoot: HTMLElement;
} {
  const view = render(
    <WindowStateProvider>
      <DesktopHarness content={content} options={options} />
      <GeometryProbe />
    </WindowStateProvider>,
  );
  stubLayout(view.getByTestId("surface"), {
    clientHeight: 600,
    clientWidth: 800,
  });
  fireEvent.click(view.getByRole("button", { name: "Open notes" }));
  const windowRoot = view.container.querySelector<HTMLDivElement>(".window");
  if (!windowRoot) throw new Error("window not rendered");
  return { view, windowRoot };
}

export function committedGeometry(view: RenderResult): {
  position?: { x: number; y: number };
  size?: { height: number; width: number };
} {
  return JSON.parse(
    view.getByRole("status", { name: "committed geometry" }).textContent ??
      "{}",
  );
}
