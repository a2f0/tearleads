import { expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { headersValidator } from "./headers";

const TestHeadersSchema = z.looseObject({
  "x-tearleads-test-id": z.string().min(1),
  "x-tearleads-test-size": z.string().regex(/^\d+$/u),
});

test("header validation normalizes names across HTTP runtimes", async () => {
  const app = new Hono();
  app.put("/", headersValidator(TestHeadersSchema), (c) =>
    c.json(c.req.valid("header")),
  );

  const response = await app.request("/", {
    headers: {
      "X-Tearleads-Test-Id": "test-1",
      "X-Tearleads-Test-Size": "5",
    },
    method: "PUT",
  });

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    "x-tearleads-test-id": "test-1",
    "x-tearleads-test-size": "5",
  });
});
