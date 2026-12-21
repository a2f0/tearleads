/**
 * Pure explicit state machine and analytical math for interactive time-window
 * (`30d` / `90d` / `All`) and moving-average (`off` / `7d` / `30d`) controls
 * on daily time-series SVG charts.
 *
 * `clientScript.ts` embeds every exported function here by source
 * (`Function.prototype.toString`), so each function must use only its
 * parameters, built-ins, and other functions in this module.
 */

export type TimeWindow = "30d" | "90d" | "all";
export type MovingAverageWindow = "off" | "7d" | "30d";

export type TimeSeriesControlState =
  | { readonly status: "static" }
  | {
      readonly status: "active";
      readonly window: TimeWindow;
      readonly ma: MovingAverageWindow;
    };

export type TimeSeriesControlEvent =
  | { readonly type: "enable" }
  | { readonly type: "setWindow"; readonly window: TimeWindow }
  | { readonly type: "setMa"; readonly ma: MovingAverageWindow }
  | { readonly type: "reset" };

export function timeSeriesDefaults(): {
  readonly window: TimeWindow;
  readonly ma: MovingAverageWindow;
} {
  return { window: "all", ma: "off" };
}

/** Explicit transition function for the time-series analytical controls. */
export function transitionTimeSeriesControl(
  state: TimeSeriesControlState,
  event: TimeSeriesControlEvent,
): TimeSeriesControlState {
  switch (event.type) {
    case "enable":
      if (state.status !== "static") return state;
      return { status: "active", ...timeSeriesDefaults() };
    case "setWindow":
      if (state.status === "static") return state;
      return { status: "active", window: event.window, ma: state.ma };
    case "setMa":
      if (state.status === "static") return state;
      return { status: "active", window: state.window, ma: event.ma };
    case "reset":
      if (state.status === "static") return state;
      return { status: "active", ...timeSeriesDefaults() };
  }
}

/** Convert an ISO `YYYY-MM-DD` string to an integer UTC day number. */
export function isoDateToDayNumber(date: string): number {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day)
  ) {
    return Number.NaN;
  }
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** Return the inclusive `[startIndex, endIndex]` slice of ascending ISO dates for `window`. */
export function filterDatesByWindow(
  dates: readonly string[],
  window: TimeWindow,
): { readonly startIndex: number; readonly endIndex: number } {
  if (dates.length === 0) return { startIndex: 0, endIndex: -1 };
  const endIndex = dates.length - 1;
  if (window === "all" || dates.length <= 2) {
    return { startIndex: 0, endIndex };
  }
  const spanDays = window === "30d" ? 30 : 90;
  const lastDay = isoDateToDayNumber(dates[endIndex] ?? "");
  if (!Number.isFinite(lastDay)) return { startIndex: 0, endIndex };
  const cutoffDay = lastDay - spanDays;
  let startIndex = 0;
  for (let i = 0; i <= endIndex; i++) {
    const dayNum = isoDateToDayNumber(dates[i] ?? "");
    if (Number.isFinite(dayNum) && dayNum >= cutoffDay) {
      startIndex = i;
      break;
    }
  }
  // Keep at least two points when available so line paths remain drawable.
  if (endIndex - startIndex < 1 && dates.length >= 2) {
    startIndex = endIndex - 1;
  }
  return { startIndex, endIndex };
}

export function sliceSeries<T>(
  values: readonly T[],
  startIndex: number,
  endIndex: number,
): T[] {
  if (endIndex < startIndex || values.length === 0) return [];
  return values.slice(startIndex, endIndex + 1);
}

export function movingAverageWindowDays(ma: MovingAverageWindow): number {
  if (ma === "7d") return 7;
  if (ma === "30d") return 30;
  return 0;
}

export function computeSampleMovingAverage(
  values: readonly number[],
  width: number,
): number[] {
  const result: number[] = [];
  let left = 0;
  let runningSum = 0;
  for (let right = 0; right < values.length; right++) {
    runningSum += values[right] ?? 0;
    while (right - left + 1 > width) {
      runningSum -= values[left] ?? 0;
      left++;
    }
    result.push(Math.round((runningSum / (right - left + 1)) * 100) / 100);
  }
  return result;
}

export function computeDateWindowMovingAverage(
  values: readonly number[],
  dayNums: readonly number[],
  width: number,
): number[] {
  const result: number[] = [];
  let left = 0;
  let runningSum = 0;
  for (let right = 0; right < values.length; right++) {
    runningSum += values[right] ?? 0;
    const rightDay = dayNums[right] ?? 0;
    while (left < right && rightDay - (dayNums[left] ?? 0) >= width) {
      runningSum -= values[left] ?? 0;
      left++;
    }
    result.push(Math.round((runningSum / (right - left + 1)) * 100) / 100);
  }
  return result;
}

/**
 * Trailing simple moving average.
 * When `dates` is provided, averages every point within `[date - (windowDays - 1), date]`;
 * otherwise averages the trailing `windowDays` samples.
 */
export function computeMovingAverage(
  values: readonly number[],
  windowDays: number,
  dates?: readonly string[],
): number[] {
  if (values.length === 0) return [];
  const width = Math.max(1, Math.floor(windowDays));
  const dayNums =
    dates !== undefined && dates.length === values.length
      ? dates.map(isoDateToDayNumber)
      : null;
  if (dayNums?.every(Number.isFinite)) {
    return computeDateWindowMovingAverage(values, dayNums, width);
  }
  return computeSampleMovingAverage(values, width);
}

export function interpolateDateOffset(
  prevDate: string,
  nextDate: string,
  targetDate: string,
): number {
  const prevNum = isoDateToDayNumber(prevDate);
  const nextNum = isoDateToDayNumber(nextDate);
  const targetNum = isoDateToDayNumber(targetDate);
  const span = nextNum - prevNum;
  if (span <= 0 || !Number.isFinite(targetNum)) return 0;
  return Math.max(0, Math.min(1, (targetNum - prevNum) / span));
}

/**
 * Project a milestone ISO date onto `[0, 1]` along an ascending `dates` array
 * (using index space so markers align with evenly spaced SVG chart points),
 * returning `null` if `targetDate` lies outside `[dates[0], dates.at(-1)]`.
 */
export function projectDateFraction(
  dates: readonly string[],
  targetDate: string,
): number | null {
  if (dates.length < 2) return null;
  const first = dates[0] ?? "";
  const last = dates[dates.length - 1] ?? "";
  if (targetDate < first || targetDate > last) return null;
  const denom = dates.length - 1;
  for (let i = 0; i < dates.length; i++) {
    const current = dates[i] ?? "";
    if (current === targetDate) return i / denom;
    if (current > targetDate) {
      const offset = interpolateDateOffset(
        dates[i - 1] ?? current,
        current,
        targetDate,
      );
      return (i - 1 + offset) / denom;
    }
  }
  return 1;
}
