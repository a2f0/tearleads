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

export function formatShortIsoDate(iso: string): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const dayPart = iso.slice(0, 10);
  const month = months[Number(dayPart.slice(5, 7)) - 1] ?? dayPart.slice(5, 7);
  return `${month} ${Number(dayPart.slice(8, 10))}, ${dayPart.slice(0, 4)}`;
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
      // Shared SplitCounts order: [sourceFiles, sourceCode, testFiles, testCode]
      sf += tuple[0];
      sc += tuple[1];
      tf += tuple[2];
      tc += tuple[3];
    }
    sourceCode.push(sc);
    testCode.push(tc);
    sourceFiles.push(sf);
    testFiles.push(tf);
    testRatioPct.push(sc === 0 ? 0 : Math.round((tc / sc) * 1000) / 10);
  }
  return { sourceCode, testCode, sourceFiles, testFiles, testRatioPct };
}

/** Each day's change from the previous commit day; the first day has none to compare with, so it counts 0. */
export function dailyChange(values: readonly number[]): number[] {
  return values.map((value, index) =>
    index === 0 ? 0 : value - (values[index - 1] ?? value),
  );
}

/** The indices of up to `count` days that added code, most first and, among equals, earliest first. */
export function largestDays(
  change: readonly number[],
  count: number,
): number[] {
  return change
    .map((_, index) => index)
    .filter((index) => (change[index] ?? 0) > 0)
    .sort(
      (left, right) =>
        (change[right] ?? 0) - (change[left] ?? 0) || left - right,
    )
    .slice(0, count);
}

/** The largest days chart's heading: "The 50 largest days by code added", "The largest day by code added", or "No day added code". */
export function largestDaysHeading(days: number): string {
  if (days === 0) return "No day added code";
  return days === 1
    ? "The largest day by code added"
    : `The ${days} largest days by code added`;
}

/**
 * A bar's shade by its place among `bars` bars, largest first: the ramp's
 * strongest step for the first quarter, one step weaker each quarter.
 */
export function barShade(place: number, bars: number): number {
  return 4 - Math.floor((place * 4) / bars);
}

/** A line count with its sign: "+1,200", "-300", or "0". */
export function signedCount(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toLocaleString("en-US")}`;
}

/**
 * The days that added the most code (source plus test lines against the
 * previous commit day) as one bar chart row, largest first. Each bar is as
 * tall as its lines against the largest day's, at least one pixel, and bars
 * with equal lines share the first one's shade. Columns past the last day
 * that added code stay empty. The largest bar is the chart's Tab stop. The
 * hover text needs no escaping, since it holds only words, digits, and signs.
 */
export function largestDaysChart(
  dates: readonly string[],
  sourceCode: readonly number[],
  testCode: readonly number[],
  columns: number,
  height: number,
): { readonly heading: string; readonly peak: string; readonly row: string } {
  const sourceChange = dailyChange(sourceCode);
  const testChange = dailyChange(testCode);
  const change = sourceChange.map(
    (value, index) => value + (testChange[index] ?? 0),
  );
  const top = largestDays(change, columns);
  const counts = top.map((index) => change[index] ?? 0);
  const labels = top.map(
    (index) =>
      `${formatShortIsoDate(dates[index] ?? "")}: ${signedCount(change[index] ?? 0)} lines (${signedCount(sourceChange[index] ?? 0)} source, ${signedCount(testChange[index] ?? 0)} test)`,
  );
  const cells = Array.from({ length: columns }, (_, column) => {
    const index = top[column];
    if (index === undefined) return "<td></td>";
    const count = counts[column] ?? 0;
    const tall = Math.max(1, Math.round((count / (counts[0] ?? 1)) * height));
    const shade = barShade(counts.indexOf(count), counts.length);
    return `<td class="lb-bar" data-date="${dates[index] ?? ""}" aria-label="${labels[column] ?? ""}" tabindex="${column === 0 ? "0" : "-1"}"><span class="lb-fill" data-level="${shade}" style="height:${tall}px"></span></td>`;
  });
  return {
    heading: largestDaysHeading(top.length),
    peak: labels[0] ? `Largest: ${labels[0]}` : "",
    row: `<tr>${cells.join("")}</tr>`,
  };
}

export function buildSvgLinePath(
  values: readonly number[],
  width: number,
  height: number,
  padX: number,
  padTop: number,
  padBottom: number,
  minValue: number,
  maxValue: number,
): string {
  if (values.length === 0) return "";
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padTop - padBottom);
  const span = maxValue - minValue || 1;
  return values
    .map((value, index) => {
      const x =
        values.length === 1
          ? padX + innerW / 2
          : padX + (index / (values.length - 1)) * innerW;
      const y = padTop + innerH - ((value - minValue) / span) * innerH;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function buildSvgAreaPath(
  values: readonly number[],
  width: number,
  height: number,
  padX: number,
  padTop: number,
  padBottom: number,
  minValue: number,
  maxValue: number,
): string {
  if (values.length === 0) return "";
  const line = buildSvgLinePath(
    values,
    width,
    height,
    padX,
    padTop,
    padBottom,
    minValue,
    maxValue,
  );
  const innerW = Math.max(1, width - padX * 2);
  const baseY = (height - padBottom).toFixed(1);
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
  | { readonly section: "core" }
  | { readonly section: "codebase" }
  | { readonly section: "health" }
  | { readonly section: "api" }
  | { readonly section: "formal" }
  | { readonly section: "ci" }
  | { readonly section: "reviews" }
  | null {
  const clean = hash.replace(/^#/u, "");
  if (!clean) return null;
  if (clean === "epochs") return { section: "epochs", checkpointKey: null };
  if (clean === "core" || clean === "rust") return { section: "core" };
  if (clean === "codebase") return { section: "codebase" };
  if (clean === "health") return { section: "health" };
  if (clean === "api") return { section: "api" };
  if (clean === "formal") return { section: "formal" };
  if (clean === "ci") return { section: "ci" };
  if (clean === "reviews") return { section: "reviews" };
  if (checkpointKeys.includes(clean)) {
    return { section: "epochs", checkpointKey: clean };
  }
  return null;
}

export function tabHashFor(
  tabId: string,
  pickedCheckpoint: string | null,
): string | null {
  if (tabId === "view-health") return "#health";
  if (tabId === "view-lines") return "#codebase";
  if (!tabId.startsWith("tab-")) return null;
  const section = tabId.slice(4);
  if (section === "epochs") {
    return pickedCheckpoint ? `#${pickedCheckpoint}` : "#epochs";
  }
  const route = resolveHashRoute(`#${section}`, []);
  return route && route.section === section ? `#${section}` : null;
}

/**
 * The radios a non-epoch hash route checks: Code Health (`#health`) is the
 * Codebase tab's second view, so it checks the tab and that view.
 */
export function routeRadioIds(section: string): string[] {
  if (section === "health") return ["tab-codebase", "view-health"];
  if (section === "codebase") return ["tab-codebase", "view-lines"];
  return [`tab-${section}`];
}
