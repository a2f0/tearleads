import { expect, test } from "bun:test";

// The preload (happydom.ts) puts the address back after each test. The first
// test leaves one behind, as a test of a mini-app can; the second must not see it.
const browser = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};

test("a test file starts at the fixed address", () => {
  expect(window.location.href).toBe("http://localhost/");

  browser.happyDOM.setURL("http://localhost/app/org-manager");
  window.history.replaceState({ left: "behind" }, "", "/app/org-manager");
  expect(window.location.pathname).toBe("/app/org-manager");
});

test("an address does not reach the next test", () => {
  expect(window.location.href).toBe("http://localhost/");
  expect(window.history.state).toBeNull();
});
