import { expect, test } from "bun:test";

test("Capacitor sync keeps the iOS 18 floor in a manifest Swift accepts", async () => {
  const generated = await Bun.file(
    new URL("../ios/App/CapApp-SPM/Package.swift", import.meta.url),
  ).text();

  // Swift Package Manager knows `.v18` only from tools version 6.0.
  expect(generated).toStartWith("// swift-tools-version: 6.0\n");
  expect(generated).toContain("platforms: [.iOS(.v18)]");
});
