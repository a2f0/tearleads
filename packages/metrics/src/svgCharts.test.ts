import { expect, test } from "bun:test";
import { renderCodebaseDualSvg } from "./svgCharts";

test("both lines of a codebase chart are drawn to the same scale", () => {
  const svg = renderCodebaseDualSvg({
    id: "lines",
    dates: ["2026-12-27", "2026-12-28"],
    primary: [0, 100],
    secondary: [0, 50],
    primaryLabel: "Source",
    secondaryLabel: "Tests",
    unit: "lines",
  });
  const path = (name: string) =>
    new RegExp(`class="${name}" d="([^"]*)"`, "u").exec(svg)?.[1];

  expect(path("cb-line-primary")).toBe("M10.0,184.0 L750.0,27.4");
  expect(path("cb-line-secondary")).toBe("M10.0,184.0 L750.0,105.7");
  expect(path("cb-area-primary")).toBe(
    "M10.0,184.0 L750.0,27.4 L750.0,184.0 L10.0,184.0 Z",
  );
});
