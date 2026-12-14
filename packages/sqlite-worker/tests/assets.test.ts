import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { getSqliteLicensesUrl, getSqliteWasmAssetUrl } from "../src/assets";

test("asset helpers resolve existing wasm and license files", () => {
  expect(existsSync(getSqliteWasmAssetUrl())).toBe(true);
  expect(existsSync(getSqliteLicensesUrl())).toBe(true);
});
