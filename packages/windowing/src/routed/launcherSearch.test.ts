import { expect, test } from "bun:test";
import { searchLauncherNavItems } from "./launcherSearch";
import type { RoutedPaneNavItem } from "./routedPaneNavItems";

function item(appId: string, label: string, title = label): RoutedPaneNavItem {
  return { appId, icon: undefined, label, title };
}

const ITEMS = [
  item("health", "Health"),
  item("contacts", "People", "Contacts"),
  item("notes", "Notes"),
  item("audio", "Audio Notes"),
  item("settings", "Settings"),
];

function ids(query: string): string[] {
  return searchLauncherNavItems(ITEMS, query).map(({ appId }) => appId);
}

test("an empty or blank query keeps every entry in launcher order", () => {
  expect(searchLauncherNavItems(ITEMS, "")).toBe(ITEMS);
  expect(ids("   ")).toEqual(ITEMS.map(({ appId }) => appId));
});

test("names starting with the query rank before later words and inner text", () => {
  // "Notes" starts with "n", "Audio Notes" has a word that does, and
  // "Contacts" and "Settings" only contain it, so they keep launcher order.
  expect(ids("n")).toEqual(["notes", "audio", "contacts", "settings"]);
  expect(ids("no")).toEqual(["notes", "audio"]);
  // A query spanning words still ranks as a word start.
  const spanning = searchLauncherNavItems(
    [item("xnotes", "Xnotes Pro"), item("audio", "Audio Notes Pro")],
    "notes p",
  );
  expect(spanning.map(({ appId }) => appId)).toEqual(["audio", "xnotes"]);
});

test("matching ignores the host locale's case rules", () => {
  const original = String.prototype.toLocaleLowerCase;
  // Turkish folds "I" to a dotless "ı".
  String.prototype.toLocaleLowerCase = function turkishLowerCase() {
    return original.call(this, "tr");
  };
  try {
    const found = searchLauncherNavItems([item("inbox", "Inbox")], "i");
    expect(found.map(({ appId }) => appId)).toEqual(["inbox"]);
  } finally {
    String.prototype.toLocaleLowerCase = original;
  }
});

test("matching ignores case and accents and also finds the app title", () => {
  expect(ids("NÖTES")).toEqual(["notes", "audio"]);
  expect(ids("contacts")).toEqual(["contacts"]);
  expect(ids("peo")).toEqual(["contacts"]);
  expect(ids("zzz")).toEqual([]);
});
