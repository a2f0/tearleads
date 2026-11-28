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

test("renders others, active unattributed lane styling, multi-key writer titles, and snapped mouse hover", () => {
  const multiKeySegments: Segment[] = [
    {
      authorityKind: "direct",
      endCounter: 20,
      peerId: "1",
      startCounter: 0,
      writerKeyFingerprint: "fp-ada-laptop",
      writerUserId: "ada",
    },
    {
      authorityKind: "direct",
      endCounter: 10,
      peerId: "2",
      startCounter: 0,
      writerKeyFingerprint: "fp-ada-phone",
      writerUserId: "ada",
    },
    {
      authorityKind: "direct",
      endCounter: 2,
      peerId: "3",
      startCounter: 0,
      writerKeyFingerprint: "fp-bob",
      writerUserId: "bob",
    },
    {
      authorityKind: "direct",
      endCounter: 2,
      peerId: "4",
      startCounter: 0,
      writerKeyFingerprint: "fp-carol",
      writerUserId: "carol",
    },
  ];
  const stops = [
    { endCounter: 20, peerId: "1", startCounter: 0 }, // Ada laptop
    { endCounter: 10, peerId: "2", startCounter: 0 }, // Ada phone
    { endCounter: 2, peerId: "3", startCounter: 0 }, // Bob -> others
    { endCounter: 2, peerId: "4", startCounter: 0 }, // Carol -> others
    { endCounter: 3, peerId: "5", startCounter: 0 }, // Unattributed (selected)
  ];
  const activity = buildDocumentHistoryActivity(stops, multiKeySegments, {
    maxNamedLanes: 1,
  });

  const view = render(
    <DocumentHistoryHeatmapTrack
      activity={activity}
      disabled={false}
      onSeek={() => undefined}
      position="5 / 5"
      selectedIndex={4}
      stopCount={stops.length}
    />,
  );

  const labels = Array.from(
    view.container.querySelectorAll(".explorer-document-history-heatmap-label"),
  );
  // Unresolved multi-key user indicates additional keys and lists all fingerprints in title.
  expect(labels[0]?.textContent).toBe("fp-ada-laptop (+1)");
  expect(labels[0]?.getAttribute("title")).toBe(
    "ada · fp-ada-laptop, fp-ada-phone",
  );
  expect(labels[1]?.textContent).toBe("2 others");
  expect(labels[2]?.textContent).toBe(
    EXPLORER_LABELS.documentHistoryUnattributedLane,
  );
  // Active unattributed lane preserves both --active and --unattributed modifiers.
  expect(
    labels[2]?.classList.contains(
      "explorer-document-history-heatmap-label--active",
    ),
  ).toBe(true);
  expect(
    labels[2]?.classList.contains(
      "explorer-document-history-heatmap-label--unattributed",
    ),
  ).toBe(true);

  const slider = view.getByRole("slider", {
    name: EXPLORER_LABELS.documentHistoryPositionLabel,
  }) as HTMLInputElement;
  expect(slider.getAttribute("aria-valuetext")).toBe(
    `5 / 5, ${EXPLORER_LABELS.documentHistoryUnattributedLane}`,
  );

  // Mouse pointer movement snaps the hover indicator to stop steps and clears on leave.
  slider.getBoundingClientRect = () =>
    ({
      bottom: 44,
      height: 44,
      left: 0,
      right: 116,
      toJSON: () => ({}),
      top: 0,
      width: 116,
      x: 0,
      y: 0,
    }) as DOMRect;
  fireEvent.pointerMove(slider, { clientX: 58, pointerType: "mouse" });
  const hover = view.container.querySelector(
    ".explorer-document-history-heatmap-hover",
  ) as HTMLElement | null;
  expect(hover?.style.getPropertyValue("--history-hover")).toBe("0.5");
  fireEvent.pointerLeave(slider);
  expect(
    view.container.querySelector(".explorer-document-history-heatmap-hover"),
  ).toBeNull();
});
