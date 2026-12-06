import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { PaneSide } from "../../pane/dual-pane";
import { PeerSwitcher } from "./PeerSwitcher";

afterEach(() => cleanup());

test("PeerSwitcher reflects the active peer and calls onSelectPeerSide", () => {
  const selected: PaneSide[] = [];
  const view = render(
    <PeerSwitcher
      activePeerSide="left"
      onSelectPeerSide={(side) => selected.push(side)}
    />,
  );

  const peer1 = view.getByRole("button", { name: "Peer 1" });
  const peer2 = view.getByRole("button", { name: "Peer 2" });
  expect(peer1.getAttribute("aria-pressed")).toBe("true");
  expect(peer1.classList.contains("peer-switcher-button--active")).toBe(true);
  expect(peer2.getAttribute("aria-pressed")).toBe("false");
  expect(peer2.classList.contains("peer-switcher-button--active")).toBe(false);

  fireEvent.click(peer2);
  expect(selected).toEqual(["right"]);

  view.rerender(
    <PeerSwitcher
      activePeerSide="right"
      onSelectPeerSide={(side) => selected.push(side)}
    />,
  );
  expect(peer1.getAttribute("aria-pressed")).toBe("false");
  expect(peer2.getAttribute("aria-pressed")).toBe("true");
  expect(peer2.classList.contains("peer-switcher-button--active")).toBe(true);

  fireEvent.click(peer1);
  expect(selected).toEqual(["right", "left"]);
});
