/**
 * Pure client-side decision functions embedded into the built HTML page.
 *
 * Every function exported here is serialized by its source
 * (`Function.prototype.toString`), so each function may use only its
 * parameters, built-ins, and other functions in this module.
 */

export type TooltipState<Target> =
  | { readonly status: "hidden" }
  | {
      readonly status: "hover";
      readonly target: Target;
      readonly focused: Target | null;
    }
  | { readonly status: "focus"; readonly target: Target };

export type TooltipEvent<Target> =
  | { readonly type: "enter"; readonly target: Target }
  | { readonly type: "leave" }
  | { readonly type: "focus"; readonly target: Target }
  | { readonly type: "blur" }
  | { readonly type: "dismiss" };

export function focusedTarget<Target>(
  state: TooltipState<Target>,
): Target | null {
  if (state.status === "focus") return state.target;
  return state.status === "hover" ? state.focused : null;
}

/** Explicit tooltip state machine: latest pointer or keyboard move wins. */
export function nextTooltip<Target>(
  state: TooltipState<Target>,
  event: TooltipEvent<Target>,
): TooltipState<Target> {
  switch (event.type) {
    case "enter":
      return {
        status: "hover",
        target: event.target,
        focused: focusedTarget(state),
      };
    case "leave":
      if (state.status !== "hover") return state;
      return state.focused === null
        ? { status: "hidden" }
        : { status: "focus", target: state.focused };
    case "focus":
      return { status: "focus", target: event.target };
    case "blur":
      return state.status === "hover"
        ? { status: "hover", target: state.target, focused: null }
        : { status: "hidden" };
    case "dismiss":
      return { status: "hidden" };
  }
}

export function placeTooltip(
  anchor: {
    readonly left: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
  },
  tip: { readonly width: number; readonly height: number },
  viewportWidth: number,
): { readonly left: number; readonly top: number } {
  const left = Math.max(
    8,
    Math.min(
      anchor.left + anchor.width / 2 - tip.width / 2,
      viewportWidth - tip.width - 8,
    ),
  );
  const above = anchor.top - tip.height - 6;
  return { left, top: above >= 0 ? above : anchor.bottom + 6 };
}

export function insideHorizontal(
  item: { readonly left: number; readonly right: number },
  box: { readonly left: number; readonly right: number },
): boolean {
  return item.right > box.left && item.left < box.right;
}

export function stepGrid(
  key: string,
  row: number,
  column: number,
): readonly [number, number] | null {
  switch (key) {
    case "ArrowLeft":
      return [row, column - 1];
    case "ArrowRight":
      return [row, column + 1];
    case "ArrowUp":
      return [row - 1, column];
    case "ArrowDown":
      return [row + 1, column];
    default:
      return null;
  }
}

export function chosenSummary(
  chosen: readonly boolean[],
  singular: string,
  plural: string,
): string {
  const count = chosen.filter(Boolean).length;
  if (count === 0) return `No ${plural}`;
  if (count < chosen.length) return `${count} of ${chosen.length} ${plural}`;
  return count === 1 ? `1 ${singular}` : `All ${count} ${plural}`;
}

export function formatCompactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function sumSelectedSeries(
  days: readonly {
    readonly date: string;
    readonly modules: Readonly<
      Record<string, readonly [number, number, number, number]>
    >;
  }[],
  selectedModules: readonly string[],
): {
  readonly sourceCode: number[];
  readonly testCode: number[];
  readonly sourceFiles: number[];
  readonly testFiles: number[];
  readonly testRatioPct: number[];
} {
  const sourceCode: number[] = [];
  const testCode: number[] = [];
  const sourceFiles: number[] = [];
  const testFiles: number[] = [];
  const testRatioPct: number[] = [];

  for (const day of days) {
    let sc = 0;
    let tc = 0;
    let sf = 0;
    let tf = 0;
    for (const mod of selectedModules) {
      const tuple = day.modules[mod];
      if (!tuple) continue;
      sc += tuple[0];
      tc += tuple[1];
      sf += tuple[2];
      tf += tuple[3];
    }
    sourceCode.push(sc);
    testCode.push(tc);
    sourceFiles.push(sf);
    testFiles.push(tf);
    testRatioPct.push(sc === 0 ? 0 : Math.round((tc / sc) * 1000) / 10);
  }
  return { sourceCode, testCode, sourceFiles, testFiles, testRatioPct };
}

export function buildSvgLinePath(
  values: readonly number[],
  width: number,
  height: number,
  padX: number,
  padY: number,
  minValue: number,
  maxValue: number,
): string {
  if (values.length === 0) return "";
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);
  const span = maxValue - minValue || 1;
  return values
    .map((value, index) => {
      const x =
        values.length === 1
          ? padX + innerW / 2
          : padX + (index / (values.length - 1)) * innerW;
      const y = padY + innerH - ((value - minValue) / span) * innerH;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function buildSvgAreaPath(
  values: readonly number[],
  width: number,
  height: number,
  padX: number,
  padY: number,
  minValue: number,
  maxValue: number,
): string {
  if (values.length === 0) return "";
  const line = buildSvgLinePath(
    values,
    width,
    height,
    padX,
    padY,
    minValue,
    maxValue,
  );
  const innerW = Math.max(1, width - padX * 2);
  const baseY = (height - padY).toFixed(1);
  const firstX = (values.length === 1 ? padX + innerW / 2 : padX).toFixed(1);
  const lastX = (
    values.length === 1 ? padX + innerW / 2 : padX + innerW
  ).toFixed(1);
  return `${line} L${lastX},${baseY} L${firstX},${baseY} Z`;
}

export function resolveHashRoute(
  hash: string,
  checkpointKeys: readonly string[],
):
  | { readonly section: "epochs"; readonly checkpointKey: string | null }
  | { readonly section: "codebase"; readonly date: string | null }
  | null {
  const clean = hash.replace(/^#/u, "");
  if (!clean) return null;
  if (clean === "epochs") return { section: "epochs", checkpointKey: null };
  if (clean === "codebase") return { section: "codebase", date: null };
  if (clean.startsWith("codebase/")) {
    const date = clean.slice("codebase/".length);
    return /^\d{4}-\d{2}-\d{2}$/u.test(date)
      ? { section: "codebase", date }
      : { section: "codebase", date: null };
  }
  if (checkpointKeys.includes(clean)) {
    return { section: "epochs", checkpointKey: clean };
  }
  return null;
}
