import { afterEach, describe, expect, test } from "bun:test";
import { WindowStateProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { openPageAt } from "../../../../test/helpers/pageAddress";
import {
  type CalendarDisplayPreferences,
  DEFAULT_CALENDAR_PREFERENCES,
  loadCalendarPreferences,
  saveCalendarPreferences,
} from "../model/calendarPreferences";
import { useCalendarPreferences } from "./useCalendarPreferences";

const TEST_MINI_APPS = createMiniApps();

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

describe("useCalendarPreferences", () => {
  test("switches identities with stable references and isolates stored preferences", () => {
    saveCalendarPreferences("id-a", {
      ...DEFAULT_CALENDAR_PREFERENCES,
      hiddenCalendarIds: ["cal-a"],
      view: "week",
    });
    saveCalendarPreferences("id-b", {
      ...DEFAULT_CALENDAR_PREFERENCES,
      hiddenCalendarIds: ["cal-b"],
      overlays: { birthday: false, expiration: true, todo_due: true },
      view: "agenda",
    });

    const observed: CalendarDisplayPreferences[] = [];

    function Harness({
      identityScope,
      tick,
    }: {
      readonly identityScope: string;
      readonly tick: number;
    }) {
      const { preferences, setView } = useCalendarPreferences(identityScope);
      observed.push(preferences);
      return (
        <div>
          <span data-testid="view">{preferences.view}</span>
          <span data-testid="hidden">
            {preferences.hiddenCalendarIds.join(",")}
          </span>
          <span data-testid="tick">{tick}</span>
          <button onClick={() => setView("day")} type="button">
            Switch Day
          </button>
        </div>
      );
    }

    openPageAt("/app/calendar");
    const view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps: TEST_MINI_APPS }}
          mode="routed"
        >
          <Harness identityScope="id-a" tick={0} />
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );
    expect(view.getByTestId("view").textContent).toBe("week");
    expect(view.getByTestId("hidden").textContent).toBe("cal-a");

    // Switch identity to id-b with saved preferences.
    observed.length = 0;
    view.rerender(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps: TEST_MINI_APPS }}
          mode="routed"
        >
          <Harness identityScope="id-b" tick={1} />
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );
    expect(view.getByTestId("view").textContent).toBe("agenda");
    expect(view.getByTestId("hidden").textContent).toBe("cal-b");
    const afterSwitchRef = observed.at(-1);

    // Re-rendering under id-b without updates must keep the exact same
    // preferences and overlays object reference (no render loop).
    view.rerender(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps: TEST_MINI_APPS }}
          mode="routed"
        >
          <Harness identityScope="id-b" tick={2} />
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );
    expect(observed.at(-1)).toBe(afterSwitchRef);
    expect(observed.at(-1)?.overlays).toBe(afterSwitchRef?.overlays);

    // Updating id-b persists only to id-b and leaves id-a untouched.
    fireEvent.click(view.getByRole("button", { name: "Switch Day" }));
    expect(view.getByTestId("view").textContent).toBe("day");
    expect(loadCalendarPreferences("id-b").view).toBe("day");
    expect(loadCalendarPreferences("id-a").view).toBe("week");
  });

  test("un-hides target calendar on routed calendars/<id> deep link and replaces URL", async () => {
    saveCalendarPreferences("id-routed", {
      ...DEFAULT_CALENDAR_PREFERENCES,
      hiddenCalendarIds: ["cal-hidden", "cal-other"],
    });

    function Harness() {
      const { preferences } = useCalendarPreferences("id-routed");
      return (
        <span data-testid="hidden">
          {preferences.hiddenCalendarIds.join(",")}
        </span>
      );
    }

    openPageAt("/app/calendar/calendars/cal-hidden");
    const view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps: TEST_MINI_APPS }}
          mode="routed"
        >
          <Harness />
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId("hidden").textContent).toBe("cal-other");
      expect(window.location.pathname).toBe("/app/calendar");
    });
    expect(loadCalendarPreferences("id-routed").hiddenCalendarIds).toEqual([
      "cal-other",
    ]);
  });
});
