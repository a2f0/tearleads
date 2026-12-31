import { afterEach, expect, spyOn, test } from "bun:test";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  localTodayIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type {
  CalendarSearchResultRow,
  SearchCalendarItemsResult,
} from "@tearleads/client-sdk";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import {
  createCalendarFromMiniApp,
  createEventFromMiniApp,
  dismissDialogWithEscape,
  findNamedDialog,
  getCalendarHeading,
  getCalendarRoot,
  openCalendarWindow,
  resetCalendarPaneEnvironment,
  seedPassportInExplorer,
} from "../../../../test/helpers/calendar/calendarMiniAppHarness";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { renderLifecyclePane } from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { hasPendingPageDocumentWrites } from "../../../providers/db/pageDocumentWrites";
import * as engineCalendarSearch from "../../../providers/engine/search/engineCalendarSearch";
import { formatCalendarHeading } from "../model/calendarViewModel";

afterEach(resetCalendarPaneEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function listResultButtonTexts(resultsRegion: HTMLElement): string[] {
  return Array.from(
    resultsRegion.querySelectorAll<HTMLButtonElement>(
      "button[data-keyboard-item-key]",
    ),
  ).map((button) => button.textContent ?? "");
}

test(
  "Calendar search supports typing, keyboard shortcuts, Date/Relevance ordering, live sidebar filtering, and jumping to a matched date",
  async () => {
    const today = localTodayIso();
    const futureDate = addMonthsAnchoredIso(today, 3);
    const pastDate = addDaysIso(today, -10);
    const { view } = renderLifecyclePane(createTestHostConfig());
    await generateIdentityAndWaitForDb(view);

    // Seed a Passport expiration matching "Summit" so we can verify vault
    // overlays stay live during calendar search.
    await seedPassportInExplorer(view, {
      expirationDate: addDaysIso(today, 5),
      fullName: "Summit Traveler",
    });

    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);
    const searchInput = cal.getByRole<HTMLInputElement>("searchbox", {
      name: "Search calendar events",
    });
    // Calendar opens with its search box focused, as Explorer does, once:
    // focus moved away is not taken back while the user works.
    await waitFor(() => expect(document.activeElement).toBe(searchInput));
    act(() => searchInput.blur());
    await createCalendarFromMiniApp(view, calendarWindow, "Work");
    await createCalendarFromMiniApp(view, calendarWindow, "Personal");

    // Past event with "Summit" in title (highest relevance, but past date).
    await createEventFromMiniApp({
      calendarName: "Work",
      calendarWindow,
      location: "Alpine Lodge",
      startDate: pastDate,
      title: "Summit Keynote",
      view,
      waitForClose: true,
    });
    // Future event 3 months ahead matching "Summit" only in notes (lower relevance, upcoming date).
    await createEventFromMiniApp({
      calendarName: "Personal",
      calendarWindow,
      notes: "Pack gear for Summit trip and check trail map",
      startDate: futureDate,
      title: "Trail Packing",
      view,
      waitForClose: true,
    });
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));

    const calendarRoot = getCalendarRoot(calendarWindow);

    // Pressing "/" focuses the Calendar search input.
    expect(document.activeElement).not.toBe(searchInput);
    fireEvent.keyDown(calendarRoot, { key: "/" });
    expect(document.activeElement).toBe(searchInput);

    // Typing shows matches across all dates (past, upcoming, and vault overlay) with <mark> highlights.
    fireEvent.change(searchInput, { target: { value: "Summit" } });
    const resultsRegion = await waitFor(
      () => {
        const region = cal.getByRole("region", {
          name: "Calendar search results",
        });
        expect(listResultButtonTexts(region)).toHaveLength(3);
        return region;
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    // Default ordering is Date: upcoming dates (passport +5d, future +3m) first, past (-10d) last.
    const dateOrderTexts = listResultButtonTexts(resultsRegion);
    expect(dateOrderTexts[0]).toContain("Summit Traveler");
    expect(dateOrderTexts[1]).toContain("Trail Packing");
    expect(dateOrderTexts[2]).toContain("Summit Keynote");
    expect(resultsRegion.querySelectorAll("mark").length).toBeGreaterThan(0);

    // Toggling to Relevance ranks title matches ("Summit Keynote" / "Summit Traveler") ahead of notes-only match ("Trail Packing").
    fireEvent.click(
      within(resultsRegion).getByRole("button", { name: "Relevance" }),
    );
    await waitFor(() => {
      const relevanceTexts = listResultButtonTexts(resultsRegion);
      expect(relevanceTexts[2]).toContain("Trail Packing");
    });

    // Switch back to Date ordering.
    fireEvent.click(
      within(resultsRegion).getByRole("button", { name: "Date" }),
    );

    // Live sidebar filtering: hiding "Work" removes Summit Keynote without dropping the Passport overlay.
    fireEvent.click(cal.getByLabelText("Work"));
    await waitFor(() => {
      const texts = listResultButtonTexts(resultsRegion);
      expect(texts).toHaveLength(2);
      expect(texts.some((t) => t.includes("Summit Keynote"))).toBe(false);
      expect(texts.some((t) => t.includes("Summit Traveler"))).toBe(true);
    });

    // Toggling Expirations & Renewals off hides the Passport overlay live.
    fireEvent.click(cal.getByLabelText("Expirations & Renewals"));
    await waitFor(() => {
      const texts = listResultButtonTexts(resultsRegion);
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain("Trail Packing");
    });

    // Restore Work calendar so both events are visible.
    fireEvent.click(cal.getByLabelText("Work"));
    await waitFor(() => {
      expect(listResultButtonTexts(resultsRegion)).toHaveLength(2);
    });

    // ArrowDown in search input moves focus to the first result row.
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    const firstResultButton = resultsRegion.querySelector<HTMLButtonElement>(
      "button[data-keyboard-item-key]",
    );
    expect(firstResultButton).toBeTruthy();
    expect(document.activeElement).toBe(firstResultButton);

    // Escape from a focused result row clears search and restores Month view without closing the Calendar window.
    if (!firstResultButton) throw new Error("Expected first result button.");
    fireEvent.keyDown(firstResultButton, { key: "Escape" });
    await waitFor(() => {
      expect(searchInput.value).toBe("");
      expect(cal.getByRole("region", { name: "Month grid" })).toBeTruthy();
    });
    expect(calendarWindow.isConnected).toBe(true);

    // Search again and click the future match ("Trail Packing", +3 months):
    // exits search, moves anchorDate to futureDate's month, and opens Edit Event modal.
    fireEvent.change(searchInput, { target: { value: "Trail" } });
    const trailButton = await waitFor(
      () => {
        const region = cal.getByRole("region", {
          name: "Calendar search results",
        });
        return within(region).getByRole("button", {
          name: /Trail Packing/iu,
        });
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    fireEvent.click(trailButton);

    const editDialog = await findNamedDialog(view, "Edit Event");
    expect(editDialog).toBeTruthy();
    expect(searchInput.value).toBe("");
    expect(cal.getByRole("region", { name: "Month grid" })).toBeTruthy();
    expect(getCalendarHeading(calendarRoot)).toBe(
      formatCalendarHeading("month", futureDate, 0),
    );

    // Closing the modal leaves the user anchored on futureDate's month.
    await dismissDialogWithEscape(view);
    expect(getCalendarHeading(calendarRoot)).toBe(
      formatCalendarHeading("month", futureDate, 0),
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "Calendar search ignores stale out-of-order responses from earlier queries",
  async () => {
    const today = localTodayIso();
    const { view } = renderLifecyclePane(createTestHostConfig());
    await generateIdentityAndWaitForDb(view);

    const calendarWindow = await openCalendarWindow(view);
    const cal = within(calendarWindow);

    const pendingResolvers: Array<{
      readonly query: string;
      readonly resolve: (result: SearchCalendarItemsResult) => void;
    }> = [];
    const searchSpy = spyOn(
      engineCalendarSearch,
      "searchEngineCalendarItems",
    ).mockImplementation(
      (_client, input) =>
        new Promise<SearchCalendarItemsResult>((resolve) => {
          pendingResolvers.push({ query: input.query, resolve });
        }),
    );

    try {
      const searchInput = cal.getByRole<HTMLInputElement>("searchbox", {
        name: "Search calendar events",
      });

      // Trigger first query "alpha", wait until it fires.
      fireEvent.change(searchInput, { target: { value: "alpha" } });
      await waitFor(() =>
        expect(pendingResolvers.some((entry) => entry.query === "alpha")).toBe(
          true,
        ),
      );

      // Trigger second query "beta" before "alpha" resolves.
      fireEvent.change(searchInput, { target: { value: "beta" } });
      await waitFor(() =>
        expect(pendingResolvers.some((entry) => entry.query === "beta")).toBe(
          true,
        ),
      );

      const alphaReq = pendingResolvers.find((e) => e.query === "alpha");
      const betaReq = pendingResolvers.find((e) => e.query === "beta");
      if (!alphaReq || !betaReq) {
        throw new Error("Expected both alpha and beta search requests.");
      }

      const makeRow = (id: string, title: string): CalendarSearchResultRow => ({
        allDay: true,
        calendarColor: "blue",
        canWrite: true,
        category: "event",
        containerId: "root",
        documentId: "doc-1",
        documentKind: "calendar",
        documentTitle: "Work",
        endDate: today,
        endTime: null,
        exdates: [],
        itemKey: `event:${id}`,
        localId: "cal-1",
        location: "",
        locationSegments: [],
        matchSource: "word",
        notes: "",
        notesSnippet: null,
        repeat: "",
        repeatInterval: 1,
        repeatUntil: null,
        rowId: id,
        startDate: today,
        startTime: null,
        timeZone: null,
        title,
        titleSegments: [{ highlighted: true, text: title }],
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      // Resolve newer query ("beta") first.
      betaReq.resolve({
        items: [makeRow("b1", "Beta Launch")],
        totalCount: 1,
        unhydratedDocumentCount: 0,
      });
      const resultsRegion = cal.getByRole("region", {
        name: "Calendar search results",
      });
      await waitFor(() => {
        expect(listResultButtonTexts(resultsRegion)).toHaveLength(1);
        expect(listResultButtonTexts(resultsRegion)[0]).toContain(
          "Beta Launch",
        );
      });

      // Now resolve stale query ("alpha") late: UI must keep "Beta Launch".
      alphaReq.resolve({
        items: [makeRow("a1", "Alpha Stale")],
        totalCount: 1,
        unhydratedDocumentCount: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(listResultButtonTexts(resultsRegion)).toHaveLength(1);
      expect(listResultButtonTexts(resultsRegion)[0]).toContain("Beta Launch");
      expect(within(resultsRegion).queryByText("Alpha Stale")).toBeNull();
    } finally {
      searchSpy.mockRestore();
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
