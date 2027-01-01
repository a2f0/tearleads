import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import { loadProjectionManifestBundleOfKind } from "./writerProjectionManifestDependencies";

test("a cited manifest is loaded only as the kind it is", async () => {
  const root = await bootstrapRoot(await registeredUser());
  const manifestCache = new Map();
  const load = (objectKind: "container" | "document") =>
    loadProjectionManifestBundleOfKind({
      executor: db,
      manifestCache,
      manifestHash: root.bundle.manifestHash,
      objectKind,
      wrongKind: "The cited manifest has the wrong object kind",
    });
  const refused = {
    message: "The cited manifest has the wrong object kind",
    status: 409,
  };

  await expect(load("document")).rejects.toMatchObject(refused);
  expect(await load("container")).toMatchObject({
    manifestHash: root.bundle.manifestHash,
  });
  // The cache keeps what was loaded, not what one caller asked for.
  await expect(load("document")).rejects.toMatchObject(refused);
});
