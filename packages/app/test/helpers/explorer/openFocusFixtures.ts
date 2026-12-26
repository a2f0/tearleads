import { spyOn } from "bun:test";

/** Focuses a new button, inside a container with the given attributes. */
export function focusInNewElement(attributes: Record<string, string> = {}) {
  const container = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) {
    container.setAttribute(name, value);
  }
  const button = document.createElement("button");
  container.append(button);
  document.body.append(container);
  button.focus();
  return { button, remove: () => container.remove() };
}

/** Makes the page a touch-first device until the returned spy is restored. */
export function mockTouchFirstDevice() {
  return spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        addEventListener: () => undefined,
        matches: query === "(pointer: coarse)",
        media: query,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
}
