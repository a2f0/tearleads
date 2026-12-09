import { describe, expect, test } from "bun:test";
import {
  canClearSearchSubmission,
  createInitialSearchSubmissionState,
  hasActiveSearchSubmission,
  isSearchSubmissionAllResults,
  needsSearchSubmissionDebounce,
  readEffectiveSearchQuery,
  transitionSearchSubmissionState,
} from "./searchSubmissionMachine";

describe("searchSubmissionMachine", () => {
  test("initializes idle, browse-all, and text query states from restored inputs", () => {
    const idle = createInitialSearchSubmissionState({ query: "" });
    expect(idle).toEqual({ query: "", status: "idle" });
    expect(canClearSearchSubmission(idle)).toBe(false);
    expect(hasActiveSearchSubmission(idle)).toBe(false);
    expect(isSearchSubmissionAllResults(idle)).toBe(false);
    expect(readEffectiveSearchQuery(idle)).toBe("");
    expect(needsSearchSubmissionDebounce(idle)).toBe(false);

    const all = createInitialSearchSubmissionState({
      allowEmptyQuery: true,
      query: "",
    });
    expect(all).toEqual({ query: "", status: "all" });
    expect(canClearSearchSubmission(all)).toBe(true);
    expect(hasActiveSearchSubmission(all)).toBe(true);
    expect(isSearchSubmissionAllResults(all)).toBe(true);
    expect(readEffectiveSearchQuery(all)).toBe("");
    expect(needsSearchSubmissionDebounce(all)).toBe(false);

    const text = createInitialSearchSubmissionState({
      allowEmptyQuery: true,
      query: "Roadmap",
    });
    expect(text).toEqual({
      effectiveQuery: "Roadmap",
      query: "Roadmap",
      status: "query",
    });
    expect(hasActiveSearchSubmission(text)).toBe(true);
    expect(isSearchSubmissionAllResults(text)).toBe(false);
    expect(readEffectiveSearchQuery(text)).toBe("Roadmap");
    expect(needsSearchSubmissionDebounce(text)).toBe(false);
  });

  test("submits blank or whitespace queries into browse-all and avoids flicker while typing from browse-all", () => {
    let state = createInitialSearchSubmissionState({ query: "" });

    // Enter on empty box enters browse-all.
    state = transitionSearchSubmissionState(state, { type: "submit" });
    expect(state).toEqual({ query: "", status: "all" });
    expect(transitionSearchSubmissionState(state, { type: "submit" })).toBe(
      state,
    );

    // Typing while in browse-all keeps status: "all" during debounce so results do not flash idle.
    state = transitionSearchSubmissionState(state, {
      type: "change",
      value: "bu",
    });
    expect(state).toEqual({ query: "bu", status: "all" });
    expect(isSearchSubmissionAllResults(state)).toBe(true);
    expect(needsSearchSubmissionDebounce(state)).toBe(true);

    // Deleting typed input back to empty before debounce settles drops cleanly to idle.
    const clearedMidType = transitionSearchSubmissionState(state, {
      type: "change",
      value: "",
    });
    expect(clearedMidType).toEqual({ query: "", status: "idle" });
    expect(canClearSearchSubmission(clearedMidType)).toBe(false);

    // Debounce settle commits the typed query.
    state = transitionSearchSubmissionState(state, { type: "debounce-settle" });
    expect(state).toEqual({
      effectiveQuery: "bu",
      query: "bu",
      status: "query",
    });
    expect(isSearchSubmissionAllResults(state)).toBe(false);
    expect(needsSearchSubmissionDebounce(state)).toBe(false);

    // Clearing via empty change or clear event synchronously returns to idle.
    state = transitionSearchSubmissionState(state, {
      type: "change",
      value: "",
    });
    expect(state).toEqual({ query: "", status: "idle" });

    // Enter on whitespace-only normalizes query to "" in browse-all.
    state = transitionSearchSubmissionState(state, {
      type: "change",
      value: "   ",
    });
    expect(state).toEqual({ query: "   ", status: "idle" });
    state = transitionSearchSubmissionState(state, { type: "submit" });
    expect(state).toEqual({ query: "", status: "all" });

    // Clear resets browse-all to idle.
    state = transitionSearchSubmissionState(state, { type: "clear" });
    expect(state).toEqual({ query: "", status: "idle" });
    expect(transitionSearchSubmissionState(state, { type: "clear" })).toBe(
      state,
    );
  });

  test("flushes pending text queries immediately on submit and honors set-immediate", () => {
    let state = createInitialSearchSubmissionState({ query: "" });
    state = transitionSearchSubmissionState(state, {
      type: "change",
      value: "Roadmap",
    });
    expect(state).toEqual({ query: "Roadmap", status: "idle" });
    expect(needsSearchSubmissionDebounce(state)).toBe(true);

    state = transitionSearchSubmissionState(state, { type: "submit" });
    expect(state).toEqual({
      effectiveQuery: "Roadmap",
      query: "Roadmap",
      status: "query",
    });
    expect(needsSearchSubmissionDebounce(state)).toBe(false);

    state = transitionSearchSubmissionState(state, {
      type: "set-immediate",
      value: "",
    });
    expect(state).toEqual({ query: "", status: "idle" });

    state = transitionSearchSubmissionState(state, {
      type: "set-immediate",
      value: "Budget",
    });
    expect(state).toEqual({
      effectiveQuery: "Budget",
      query: "Budget",
      status: "query",
    });
  });
});
