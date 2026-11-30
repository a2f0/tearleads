import { describe, expect, test } from "bun:test";
import {
  createInitialSearchScopeState,
  transitionSearchScopeState,
} from "./searchStateMachine";

describe("searchStateMachine", () => {
  test("transitions explicit search scope state cleanly across routes, bus hand-offs, and toggles", () => {
    const initialFolder = createInitialSearchScopeState({
      activeExplorerContainerId: "folder-home",
      route: { containerId: "folder-work", kind: "folder" },
    });
    expect(initialFolder).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      includeTrash: false,
      status: "folder",
    });

    const directOnly = transitionSearchScopeState(initialFolder, {
      checked: false,
      type: "set-include-subfolders",
    });
    expect(directOnly).toMatchObject({
      containerId: "folder-work",
      includeSubfolders: false,
      status: "folder",
    });

    const globalState = transitionSearchScopeState(directOnly, {
      type: "select-global",
    });
    expect(globalState).toEqual({
      includeSubfolders: false,
      includeTrash: false,
      lastFolderId: "folder-work",
      status: "global",
    });

    const withTrash = transitionSearchScopeState(globalState, {
      checked: true,
      type: "set-include-trash",
    });
    expect(withTrash).toMatchObject({ includeTrash: true, status: "global" });

    const fromBus = transitionSearchScopeState(withTrash, {
      scope: {
        containerId: "folder-vault",
        includeSubfolders: true,
        kind: "folder",
      },
      type: "apply-bus-scope",
    });
    expect(fromBus).toEqual({
      containerId: "folder-vault",
      includeSubfolders: true,
      includeTrash: true,
      status: "folder",
    });
  });
});
