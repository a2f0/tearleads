import { describe, expect, test } from "bun:test";
import { clientSdkSubsystems } from "./clientSdkSubsystems";
import { definePackageSubsystems } from "./subsystemTypes";

describe("definePackageSubsystems", () => {
  test("prefixes paths and surfaces, prefers row surfaces, and allows explicit open markers", () => {
    const result = definePackageSubsystems(
      "demo",
      "packages/demo/src",
      [
        ["Mapped", "mapped resp", "mapped seam", ["a/"]],
        ["Explicit", "explicit resp", "explicit seam", ["b/"], ["b/index.ts"]],
        ["Open", "open resp", "open seam", ["c/"]],
      ],
      {
        Mapped: ["a/index.ts"],
        Explicit: ["b/ignored.ts"],
        Open: null,
      },
    );

    expect(result).toEqual([
      {
        name: "Mapped",
        package: "demo",
        responsibility: "mapped resp",
        seam: "mapped seam",
        paths: ["packages/demo/src/a/"],
        surface: ["packages/demo/src/a/index.ts"],
      },
      {
        name: "Explicit",
        package: "demo",
        responsibility: "explicit resp",
        seam: "explicit seam",
        paths: ["packages/demo/src/b/"],
        surface: ["packages/demo/src/b/index.ts"],
      },
      {
        name: "Open",
        package: "demo",
        responsibility: "open resp",
        seam: "open seam",
        paths: ["packages/demo/src/c/"],
      },
    ]);
  });

  test("throws when a surface map references an unknown subsystem", () => {
    expect(() =>
      definePackageSubsystems(
        "demo",
        "packages/demo/src",
        [["Known", "resp", "seam", ["a/"]]],
        { Known: ["a/index.ts"], Typo: ["b/index.ts"] },
      ),
    ).toThrow('Unknown subsystem surface "Typo"');
  });

  test("throws when a subsystem row is omitted from a surface map", () => {
    expect(() =>
      definePackageSubsystems(
        "demo",
        "packages/demo/src",
        [
          ["Covered", "resp", "seam", ["a/"]],
          ["Forgotten", "resp", "seam", ["b/"]],
        ],
        { Covered: ["a/index.ts"] },
      ),
    ).toThrow('Missing subsystem surface entry for "Forgotten"');
  });

  test("keeps only SQLite Runtime and SDK Shared Utilities open in client-sdk", () => {
    const openSubsystems = clientSdkSubsystems
      .filter((subsystem) => subsystem.surface === undefined)
      .map((subsystem) => subsystem.name);
    expect(openSubsystems).toEqual(["SQLite Runtime", "SDK Shared Utilities"]);
  });
});
