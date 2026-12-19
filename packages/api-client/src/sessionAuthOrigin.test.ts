import { afterEach, expect, test } from "bun:test";
import { sessionAuthOrigin } from "./sessionRenewal";

function setPage(href: string | undefined): void {
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: href === undefined ? undefined : new URL(href),
  });
}

afterEach(() => {
  setPage(undefined);
});

test("an absolute base URL signs for its own origin, not its path", () => {
  expect(sessionAuthOrigin("https://api.example.test/v1/")).toBe(
    "https://api.example.test",
  );
});

test("a relative or empty base URL signs for the page it resolves against", () => {
  setPage("https://app.example.test/workspace");
  for (const base of ["/api", ""])
    expect(sessionAuthOrigin(base)).toBe("https://app.example.test");
});

test("a relative base URL with no page has no API origin to sign for", () => {
  expect(() => sessionAuthOrigin("/api")).toThrow(
    "The API origin is unavailable for authentication",
  );
});
