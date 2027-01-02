import { afterEach, expect, setSystemTime, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { BloodPressureQuickAdd } from "../../blood-pressure/BloodPressureQuickAdd";
import { WeightQuickAdd } from "../../weight/WeightQuickAdd";

afterEach(() => {
  cleanup();
  setSystemTime();
});

/** Adds two entries five minutes apart through the form with these labels. */
function expectFreshTimes(
  renderForm: (onAdd: (entry: { measuredAt: string }) => void) => ReactNode,
  noun: string,
  filled: Readonly<Record<string, string>>,
) {
  const added: string[] = [];
  const view = render(renderForm((entry) => added.push(entry.measuredAt)));
  const openForm = () => {
    fireEvent.click(view.getByRole("button", { name: `Add ${noun}` }));
    return (view.getByLabelText("Quick add measured at") as HTMLInputElement)
      .value;
  };

  setSystemTime(new Date(2026, 8, 25, 14, 7));
  expect(openForm()).toBe("2026-09-25T14:07");
  for (const [label, value] of Object.entries(filled)) {
    fireEvent.change(view.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(view.getByRole("button", { name: `Save ${noun}` }));
  expect(added).toEqual(["2026-09-25T14:07"]);

  setSystemTime(new Date(2026, 8, 25, 14, 12));
  expect(openForm()).toBe("2026-09-25T14:12");
}

test("weight quick add saves a local time and refreshes it for the next entry", () => {
  expectFreshTimes(
    (onAdd) => (
      <WeightQuickAdd
        controlsDisabled={false}
        onAddRow={(entry) => {
          onAdd(entry);
          return Promise.resolve("e-new");
        }}
        onPendingChange={() => undefined}
        unit="lb"
      />
    ),
    "Entry",
    { "Quick add weight": "178.5" },
  );
});

test("blood pressure quick add saves a local time and refreshes it for the next reading", () => {
  expectFreshTimes(
    (onAdd) => (
      <BloodPressureQuickAdd
        controlsDisabled={false}
        onAddRow={(reading) => {
          onAdd(reading);
          return Promise.resolve("r-new");
        }}
        onPendingChange={() => undefined}
      />
    ),
    "Reading",
    { "Quick add diastolic": "80", "Quick add systolic": "120" },
  );
});
