/**
 * Tearleads metrics palette, aligned with packages/website/src/styles/tokens.css
 * for both light and dark color schemes, plus diverging heatmap and chart ramps.
 */

export interface Theme {
  readonly bg: string;
  readonly surface: string;
  readonly surfaceMuted: string;
  readonly ink: string;
  readonly ink2: string;
  readonly ink3: string;
  readonly line: string;
  readonly lineStrong: string;
  readonly chrome: string;
  readonly chromeInk: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly danger: string;
  readonly dangerSoft: string;
  readonly warn: string;
  readonly hover: string;
  readonly tooltip: string;
  readonly tooltipInk: string;
  readonly goodLevels: readonly [string, string, string, string];
  readonly badLevels: readonly [string, string, string];
  readonly neutralCell: string;
  readonly missingCell: string;
  readonly chartTest: string;
  readonly chartEpochBand: string;
}

export const LIGHT: Theme = {
  bg: "#f5f5f3",
  surface: "#ffffff",
  surfaceMuted: "#ebebe8",
  ink: "#1c1c1c",
  ink2: "#555555",
  ink3: "#636363",
  line: "#d6d6d2",
  lineStrong: "#858581",
  chrome: "#333333",
  chromeInk: "#ffffff",
  accent: "#1f8a4c",
  accentSoft: "rgb(31 138 76 / 12%)",
  danger: "#b00020",
  dangerSoft: "rgb(176 0 32 / 11%)",
  warn: "#9a6700",
  hover: "rgb(28 28 28 / 6%)",
  tooltip: "#1c1c1c",
  tooltipInk: "#ffffff",
  goodLevels: ["#d4f0dc", "#8cd4a4", "#3fa465", "#166838"],
  badLevels: ["#f8d4da", "#e58999", "#b00020"],
  neutralCell: "#e5e5e1",
  missingCell: "#f1f1ee",
  chartTest: "#4b6a88",
  chartEpochBand: "rgb(28 28 28 / 3.5%)",
};

export const DARK: Theme = {
  bg: "#1b1b1b",
  surface: "#242424",
  surfaceMuted: "#2e2e2e",
  ink: "#e5e5e5",
  ink2: "#b0b0b0",
  ink3: "#9e9e9e",
  line: "#363636",
  lineStrong: "#6b6b6b",
  chrome: "#141414",
  chromeInk: "#f0f0f0",
  accent: "#3fb96d",
  accentSoft: "rgb(63 185 109 / 16%)",
  danger: "#f85149",
  dangerSoft: "rgb(248 81 73 / 16%)",
  warn: "#d29922",
  hover: "rgb(255 255 255 / 8%)",
  tooltip: "#333333",
  tooltipInk: "#ffffff",
  goodLevels: ["#163824", "#1d5c36", "#2a8c50", "#46cf7a"],
  badLevels: ["#4a1c22", "#8e2935", "#e05260"],
  neutralCell: "#323232",
  missingCell: "#202020",
  chartTest: "#7aa2c9",
  chartEpochBand: "rgb(255 255 255 / 4%)",
};

export const FONT_SANS =
  'ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif';

export const FONT_MONO =
  'ui-monospace,"SF Mono",SFMono-Regular,"Cascadia Mono",Menlo,Consolas,"Liberation Mono","DejaVu Sans Mono",monospace';

export function themeCssVariables(theme: Theme): string {
  const good = theme.goodLevels
    .map((color, index) => `--good-${index + 1}:${color}`)
    .join(";");
  const bad = theme.badLevels
    .map((color, index) => `--bad-${index + 1}:${color}`)
    .join(";");
  return [
    `--bg:${theme.bg}`,
    `--surface:${theme.surface}`,
    `--surface-muted:${theme.surfaceMuted}`,
    `--ink:${theme.ink}`,
    `--ink-2:${theme.ink2}`,
    `--ink-3:${theme.ink3}`,
    `--line:${theme.line}`,
    `--line-strong:${theme.lineStrong}`,
    `--chrome:${theme.chrome}`,
    `--chrome-ink:${theme.chromeInk}`,
    `--accent:${theme.accent}`,
    `--accent-soft:${theme.accentSoft}`,
    `--danger:${theme.danger}`,
    `--danger-soft:${theme.dangerSoft}`,
    `--warn:${theme.warn}`,
    `--hover:${theme.hover}`,
    `--tooltip:${theme.tooltip}`,
    `--tooltip-ink:${theme.tooltipInk}`,
    good,
    bad,
    `--cell-neutral:${theme.neutralCell}`,
    `--cell-missing:${theme.missingCell}`,
    `--chart-test:${theme.chartTest}`,
    `--chart-epoch-band:${theme.chartEpochBand}`,
  ].join(";");
}
