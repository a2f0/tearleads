import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { TEST_SYSTEM_WARNING, TestSystemBanner } from "./TestSystemBanner";

afterEach(() => cleanup());

function renderWithWarningFlag(
  showTestSystemWarning?: boolean,
  props: { hidden?: boolean; visible?: boolean } = {},
) {
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    showTestSystemWarning,
    wsUrl: "wss://api.example.test/events",
  });
  return render(
    <AppHostConfigProvider value={hostConfig}>
      <TestSystemBanner {...props} />
    </AppHostConfigProvider>,
  );
}

test("omits the deployment warning by default in production", () => {
  expect(render(<TestSystemBanner />).container.firstChild).toBeNull();
  expect(renderWithWarningFlag().container.firstChild).toBeNull();
  expect(renderWithWarningFlag(false).container.firstChild).toBeNull();
});

test("states the deployment warning beside a warning glyph when opted in", () => {
  const { container } = renderWithWarningFlag(true);
  const banner = container.querySelector(".test-system-banner");

  expect(banner?.textContent).toBe(TEST_SYSTEM_WARNING);
  // The glyph is decoration for the sentence it sits beside, so it must not be
  // announced a second time as an image.
  expect(banner?.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
    "true",
  );
});

test("respects an explicit visible override over the host configuration", () => {
  const shown = render(<TestSystemBanner visible />);
  expect(
    shown.container.querySelector(".test-system-banner")?.textContent,
  ).toBe(TEST_SYSTEM_WARNING);

  const suppressed = renderWithWarningFlag(true, { visible: false });
  expect(suppressed.container.firstChild).toBeNull();
});

test("hides on request without unmounting when opted in", () => {
  const { container } = renderWithWarningFlag(true, { hidden: true });
  const banner = container.querySelector(".test-system-banner");

  expect(banner).toBeTruthy();
  expect(banner?.hasAttribute("hidden")).toBe(true);
});
