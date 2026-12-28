import { expect, test } from "bun:test";
import {
  formatBackupRestoreRouteSegments,
  parseBackupRestoreRouteSegments,
} from "./routes";

test("each tab has a path, and the first is the app's own", () => {
  expect(formatBackupRestoreRouteSegments("backup")).toEqual([]);
  expect(formatBackupRestoreRouteSegments("restore")).toEqual(["restore"]);
  expect(parseBackupRestoreRouteSegments([])).toBe("backup");
  expect(parseBackupRestoreRouteSegments(["restore"])).toBe("restore");
  expect(parseBackupRestoreRouteSegments(["unknown"])).toBe("backup");
});
