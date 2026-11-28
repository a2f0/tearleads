import { expect, test } from "bun:test";
import { z } from "zod";
import { configureCspSafeValidation } from "./cspSafeValidation";

test("configureCspSafeValidation enables Zod jitless mode", () => {
  const previous = z.config().jitless;
  try {
    z.config({ jitless: false });
    expect(z.config().jitless).toBe(false);
    configureCspSafeValidation();
    expect(z.config().jitless).toBe(true);
  } finally {
    z.config({ jitless: previous ?? false });
  }
});
