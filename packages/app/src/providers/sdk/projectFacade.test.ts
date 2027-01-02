import { expect, test } from "bun:test";
import { projectFacade } from "./projectFacade";

test("plain facade projection keeps only public keys and function identities", () => {
  const publicAction = () => "public";
  const facade = { internalAction: () => "internal", publicAction };
  const projected = projectFacade(facade, ["publicAction"]);

  expect(Object.keys(projected)).toEqual(["publicAction"]);
  expect(projected.publicAction).toBe(publicAction);
  expect("internalAction" in projected).toBe(false);
});
