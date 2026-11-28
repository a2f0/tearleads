import { afterEach, expect, test } from "bun:test";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { buildDocumentHistoryActivity } from "../../../../stores/document-history/documentHistoryActivity";
import { EXPLORER_LABELS } from "../../labels";
import { DocumentHistoryHeatmapTrack } from "./DocumentHistoryHeatmapTrack";

type Segment = DocumentEditAttributionResponse["segments"][number];

afterEach(() => {
  cleanup();
});

const SEGMENTS: Segment[] = [
  {
    authorityKind: "direct",
    endCounter: 10,
    peerId: "1",
    startCounter: 0,
    writerKeyFingerprint: "0123456789abcdef0123456789abcdef",
    writerUserId: "ada",
  },
  {
    authorityKind: "direct",
    endCounter: 12,
    peerId: "2",
    startCounter: 0,
    writerKeyFingerprint: "fedcba9876543210fedcba9876543210",
    writerUserId: "bob",
  },
];

const STOPS = [
  { endCounter: 4, peerId: "1", startCounter: 0 },
  { endCounter: 6, peerId: "2", startCounter: 0 },
  { endCounter: 12, peerId: "2", startCounter: 6 },
  { endCounter: 10, peerId: "1", startCounter: 4 },
];

test("renders stacked author lanes, highlights the active author, and seeks via the integrated range input", () => {
  const sought: number[] = [];
  const activity = buildDocumentHistoryActivity(STOPS, SEGMENTS);
  const view = render(
    <DocumentHistoryHeatmapTrack
      activity={activity}
      disabled={false}
      onSeek={(index) => sought.push(index)}
      position="2 / 4"
      resolveUserLabel={(userId) =>
        userId === "ada" ? "Ada" : userId === "bob" ? "Bob" : null
      }
      selectedIndex={1}
      stopCount={STOPS.length}
    />,
  );

  const labels = Array.from(
    view.container.querySelectorAll(".explorer-document-history-heatmap-label"),
  );
  expect(labels.map((label) => label.textContent)).toEqual(["Ada", "Bob"]);
  // Stop 1 belongs to Bob, so Bob's lane is active and Ada's is not.
  expect(
    labels[0]?.classList.contains(
      "explorer-document-history-heatmap-label--active",
    ),
  ).toBe(false);
  expect(
    labels[1]?.classList.contains(
      "explorer-document-history-heatmap-label--active",
    ),
  ).toBe(true);
  // Full signing identity is available on hover.
  expect(labels[0]?.getAttribute("title")).toBe(
    "Ada · ada · 0123456789abcdef0123456789abcdef",
  );

  const slider = view.getByRole("slider", {
    name: EXPLORER_LABELS.documentHistoryPositionLabel,
  }) as HTMLInputElement;
  expect(slider.value).toBe("1");
  expect(slider.max).toBe("3");
  expect(slider.getAttribute("aria-valuetext")).toBe("2 / 4, Bob");

  fireEvent.change(slider, { target: { value: "3" } });
  expect(sought).toEqual([3]);
});

test("renders a single author lane for single-author history and an Activity lane when unattributed", () => {
  const singleAuthor = buildDocumentHistoryActivity(
    STOPS.slice(0, 1),
    SEGMENTS,
  );
  const singleView = render(
    <DocumentHistoryHeatmapTrack
      activity={singleAuthor}
      disabled
      onSeek={() => undefined}
      position="1 / 1"
      resolveUserLabel={(userId) => (userId === "ada" ? "You" : null)}
      selectedIndex={0}
      stopCount={1}
    />,
  );
  expect(
    Array.from(
      singleView.container.querySelectorAll(
        ".explorer-document-history-heatmap-label",
      ),
    ).map((label) => label.textContent),
  ).toEqual(["You"]);
  expect(
    singleView
      .getByRole("slider", {
        name: EXPLORER_LABELS.documentHistoryPositionLabel,
      })
      .hasAttribute("disabled"),
  ).toBe(true);
  cleanup();

  const offline = buildDocumentHistoryActivity(STOPS, []);
  const offlineView = render(
    <DocumentHistoryHeatmapTrack
      activity={offline}
      disabled={false}
      onSeek={() => undefined}
      position="4 / 4"
      selectedIndex={3}
      stopCount={STOPS.length}
    />,
  );
  expect(
    Array.from(
      offlineView.container.querySelectorAll(
        ".explorer-document-history-heatmap-label",
      ),
    ).map((label) => label.textContent),
  ).toEqual([EXPLORER_LABELS.documentHistoryActivityLane]);
  expect(
    offlineView
      .getByRole("slider", {
        name: EXPLORER_LABELS.documentHistoryPositionLabel,
      })
      .getAttribute("aria-valuetext"),
  ).toBe("4 / 4");
});
