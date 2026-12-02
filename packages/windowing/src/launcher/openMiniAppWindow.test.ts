import { expect, test } from "bun:test";
import type {
  WindowCreateOptions,
  WindowEntry,
} from "../window/WindowStateProvider";
import type {
  LauncherDefinition,
  MiniAppDefinition,
} from "./launcherDefinition";
import {
  DEFAULT_MINI_APP_POSITION,
  type MiniAppWindowPlacement,
  type OpenMiniAppRequest,
  openMiniAppWindow,
} from "./openMiniAppWindow";

const EmptyApp = () => null;
const NOTES_APP: MiniAppDefinition = {
  createComponent: () => EmptyApp,
  iconLabel: "Quick notes",
  title: "Notes",
  windowSize: { height: 300, width: 400 },
};
const DEFINITION: LauncherDefinition = { apps: { notes: NOTES_APP } };

interface Created {
  options: WindowCreateOptions | undefined;
  x: number;
  y: number;
}

function open({
  definition = DEFINITION,
  placement,
  request = { appId: "notes" },
  windows = [],
}: {
  definition?: LauncherDefinition;
  placement?: MiniAppWindowPlacement;
  request?: OpenMiniAppRequest;
  windows?: WindowEntry[];
}) {
  const created: Created[] = [];
  const raised: string[] = [];
  const titles: string[] = [];
  const placed: OpenMiniAppRequest[] = [];
  const id = openMiniAppWindow({
    actions: {
      bringToFront: (windowId) => raised.push(windowId),
      create: (title, x, y, _component, options) => {
        titles.push(title);
        created.push({ options, x, y });
        return "new";
      },
      restore: () => {},
      updateRoute: () => {},
    },
    definition,
    placeWindow:
      placement === undefined
        ? undefined
        : (placedRequest) => {
            placed.push(placedRequest);
            return placement;
          },
    request,
    windows,
  });
  return { created, id, placed, raised, titles };
}

test("an icon label does not change the window title or app id", () => {
  const result = open({});
  expect(result.titles).toEqual(["Notes"]);
  expect(result.created[0]?.options?.appId).toBe("notes");
});

test("a new window takes the app's sidebar and status bar defaults", () => {
  const { created } = open({
    definition: {
      apps: {
        notes: {
          ...NOTES_APP,
          initialShowSidebar: false,
          initialShowStatusBar: false,
        },
      },
    },
  });
  expect(created[0]?.options).toMatchObject({
    initialShowSidebar: false,
    initialShowStatusBar: false,
  });
  expect(open({}).created[0]?.options?.initialShowStatusBar).toBeUndefined();
});

test("without a placement, a window opens at the request's position or the default, at the app's size", () => {
  expect(open({}).created).toEqual([
    {
      options: {
        appId: "notes",
        initialShowSidebar: undefined,
        size: { height: 300, width: 400 },
      },
      ...DEFAULT_MINI_APP_POSITION,
    },
  ]);
  expect(
    open({ request: { appId: "notes", position: { x: 5, y: 6 } } }).created[0],
  ).toMatchObject({ x: 5, y: 6 });
});

test("the host's placement wins over the request and the app's size", () => {
  const request = { appId: "notes", position: { x: 5, y: 6 } };
  const { created, placed } = open({
    placement: {
      fitToContent: true,
      position: { x: 40, y: 50 },
      size: { height: 100, width: 200 },
    },
    request,
  });
  expect(placed).toEqual([request]);
  expect(created).toEqual([
    {
      options: {
        appId: "notes",
        fitToContent: true,
        initialShowSidebar: undefined,
        size: { height: 100, width: 200 },
      },
      x: 40,
      y: 50,
    },
  ]);
});

test("a placement opens the window maximized", () => {
  const { created } = open({ placement: { maximized: true } });
  expect(created[0]?.options).toMatchObject({ maximized: true });
  expect(open({}).created[0]?.options?.maximized).toBeUndefined();
});

test("a placement that leaves fields out keeps the request's position and the app's size", () => {
  const { created } = open({
    placement: {},
    request: { appId: "notes", position: { x: 5, y: 6 } },
  });
  expect(created).toEqual([
    {
      options: {
        appId: "notes",
        initialShowSidebar: undefined,
        size: { height: 300, width: 400 },
      },
      x: 5,
      y: 6,
    },
  ]);
});

test("an open window is raised without placing a new one", () => {
  const existing: WindowEntry = {
    appId: "notes",
    component: EmptyApp,
    id: "w1",
    initialX: 0,
    initialY: 0,
    maximized: false,
    minimized: true,
    title: "Notes",
    zIndex: 1,
  };
  const { created, id, placed, raised } = open({
    placement: { position: { x: 1, y: 1 } },
    windows: [existing],
  });
  expect({ created, id, placed, raised }).toEqual({
    created: [],
    id: "w1",
    placed: [],
    raised: ["w1"],
  });
});
