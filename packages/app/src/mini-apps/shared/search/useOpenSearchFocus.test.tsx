import { afterEach, expect, test } from "bun:test";
import {
  KEYBOARD_PANE_ATTR,
  KEYBOARD_PANE_HOST_ATTR,
} from "@tearleads/windowing";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import {
  type OpenSearchFocusRequest,
  useOpenSearchFocus,
  useOpenSearchFocusRequest,
} from "./useOpenSearchFocus";

afterEach(() => {
  cleanup();
});

function SearchContent(props: { readonly request: OpenSearchFocusRequest }) {
  const inputRef = useRef<HTMLInputElement>(null);
  useOpenSearchFocus(inputRef, props.request);
  return <input aria-label="Search" ref={inputRef} type="search" />;
}

// An app that asks once, above its setup gate, and remounts its content for
// each workspace, as Calendar does.
function OpeningApp(props: {
  readonly ready: boolean;
  readonly scope: string;
}) {
  const request = useOpenSearchFocusRequest();
  return props.ready ? (
    <SearchContent key={props.scope} request={request} />
  ) : (
    <p>Setting up</p>
  );
}

// A nav link or desktop icon that opened the app, outside any window.
function focusOpener() {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  return { opener, remove: () => opener.remove() };
}

test("the element focused as an app opens hands focus to its search box once the gate opens", () => {
  const { opener, remove } = focusOpener();
  try {
    const view = render(<OpeningApp ready={false} scope="home" />);
    expect(document.activeElement).toBe(opener);

    view.rerender(<OpeningApp ready scope="home" />);
    expect(document.activeElement).toBe(
      view.getByRole("searchbox", { name: "Search" }),
    );
  } finally {
    remove();
  }
});

/** Focuses a tile in a launcher sheet that is open, or that has just closed. */
function focusLauncherTile(open: boolean) {
  const { opener, remove } = focusOpener();
  const sheet = document.createElement("aside");
  sheet.className = "routed-pane-sheet";
  sheet.setAttribute("data-open", String(open));
  opener.replaceWith(sheet);
  sheet.append(opener);
  opener.focus();
  return {
    opener,
    remove: () => {
      remove();
      sheet.remove();
    },
  };
}

test("a launcher left open over a loading app keeps its focus", () => {
  const { opener, remove } = focusLauncherTile(true);
  try {
    const view = render(<OpeningApp ready={false} scope="home" />);
    view.rerender(<OpeningApp ready scope="home" />);
    expect(document.activeElement).toBe(opener);
  } finally {
    remove();
  }
});

test("a launcher that closed as it opened the app hands focus on", () => {
  const { remove } = focusLauncherTile(false);
  try {
    const view = render(<OpeningApp ready={false} scope="home" />);
    view.rerender(<OpeningApp ready scope="home" />);
    expect(document.activeElement).toBe(
      view.getByRole("searchbox", { name: "Search" }),
    );
  } finally {
    remove();
  }
});

test("content remounted after the request settles leaves focus where it is", () => {
  const { opener, remove } = focusOpener();
  try {
    const view = render(<OpeningApp ready scope="home" />);
    const first = view.getByRole("searchbox", { name: "Search" });
    expect(document.activeElement).toBe(first);

    act(() => opener.focus());
    view.rerender(<OpeningApp ready scope="work" />);
    const second = view.getByRole("searchbox", { name: "Search" });
    expect(second).not.toBe(first);
    expect(document.activeElement).toBe(opener);
  } finally {
    remove();
  }
});

test("routed content pane fallback focus hands off to the search box once the gate opens", () => {
  const view = render(
    <section {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}>
      <main {...{ [KEYBOARD_PANE_ATTR]: "content" }} tabIndex={-1}>
        <OpeningApp ready={false} scope="home" />
      </main>
    </section>,
  );

  const main = view.container.querySelector("main");
  if (!(main instanceof HTMLElement)) {
    throw new Error("Expected routed content main element.");
  }
  act(() => main.focus());
  expect(document.activeElement).toBe(main);

  view.rerender(
    <section {...{ [KEYBOARD_PANE_HOST_ATTR]: "true" }}>
      <main {...{ [KEYBOARD_PANE_ATTR]: "content" }} tabIndex={-1}>
        <OpeningApp ready scope="home" />
      </main>
    </section>,
  );
  expect(document.activeElement).toBe(
    view.getByRole("searchbox", { name: "Search" }),
  );
});
